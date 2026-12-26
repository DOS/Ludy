// SPDX-License-Identifier: AGPL-3.0-only
// Mobile-first public direct signing link ceremony (/-/sign/d#<token>, zero query tokens, zero CAPTCHA, optional OTP gate) (#3551).
import { useNavigate } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { Stepper } from '@ludy/ui/components/stepper';
import { cn } from '@ludy/ui/lib/utils';
import { PdfCanvasViewer } from '../components/sign/pdf-canvas-viewer.tsx';
import { CounterpartySummaryBanner } from '../components/sign/shared-summary-card.tsx';
import { PostSignReceiptCard } from '../components/sign/post-sign-receipt-card.tsx';
import {
  getBrandedCtaAttributes,
  SignBrandedFooter,
  SignBrandedHeader,
  SignPublicHeaderActions,
} from '../components/sign/sign-public-branding.tsx';
import { ErrorText, ListSkeleton, ScreenTitle } from '../components/ui.tsx';
import {
  publicDirectSignApi,
  PublicSignError,
  type PublicDirectSignViewState,
} from '../lib/sign-api.ts';
import type {
  SignDirectFieldValues,
  SignDirectFormField,
  SignDirectIntakeField,
} from '@ludy/kernel-contract';
import {
  buildSigningUrl,
  forgetDirectSignToken,
  pendingDirectSignToken,
  pendingSignToken,
  readSignTokenFromHash,
  rememberDirectSignToken,
  rememberSignToken,
  scrubSignTokenHash,
  SIGN_PAGE_PATH,
  subscribeToHash,
} from '../lib/sign-hash.ts';
import { publicErrorMessage } from '../lib/public-errors.ts';
import { toast } from '../lib/toast.ts';
import type { CeremonyFieldAnswer } from '../lib/sign-ceremony-validation.ts';
import {
  findNextIncompleteField,
  getRequiredFieldProgress,
  isAltNShortcut,
  type PublicSignNavField,
} from '../features/sign/public-sign-field-nav.ts';
import { rememberDirectHandoffReceiptMeta } from '../features/sign/post-sign-receipt.ts';

type DirectReadyView = Extract<PublicDirectSignViewState, { state: 'ready' }>;
type DirectOtpView = Extract<PublicDirectSignViewState, { state: 'otp_required' }>;
type DirectCompletedView = Extract<PublicDirectSignViewState, { state: 'already_completed' }>;

const SIMPLE_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type DirectFieldHintCode =
  | 'placeholder'
  | 'taxCodeFormat'
  | 'cccdFormat'
  | 'phoneFormat'
  | 'amountFormat';

const DIRECT_TAX_CODE_KEY_RE = /(?:^|[_\-\s])(mst|tax[_\s]?code|ma[_\s]?so[_\s]?thue)(?:$|[_\-\s])/iu;
const DIRECT_CCCD_KEY_RE = /(?:^|[_\-\s])(cccd|cmnd|id[_\s]?number|so[_\s]?cccd|so[_\s]?cmnd)(?:$|[_\-\s])/iu;
const DIRECT_PHONE_KEY_RE = /(?:^|[_\-\s])(phone|sdt|so[_\s]?dien[_\s]?thoai|dien[_\s]?thoai|tel|mobile)(?:$|[_\-\s])/iu;
const DIRECT_AMOUNT_KEY_RE = /(?:^|[_\-\s])(amount|price|total|fee|gia|tien|deposit|so[_\s]?luong|qty|quantity)(?:$|[_\-\s])/iu;
const DIRECT_PLACEHOLDER_RE = /^(?:test|testing|xxx+|asdf+|qwerty|123456+|abc+|n\/a|na|none|null|tbd|todo|sample|demo)$/i;
const DIRECT_TAX_CODE_VAL_RE = /^\d{10}(?:-\d{3})?$/;
const DIRECT_CCCD_VAL_RE = /^(?:\d{9}|\d{12})$/;
const DIRECT_PHONE_VAL_RE = /^0\d{9}$/;

/** Pure human-readable label derived from a template merge variable key. */
export function formatDirectMergeVarLabel(varKey: string): string {
  const spaced = varKey
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!spaced) return varKey;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** 100% client-side deterministic Vietnam SME format hint for Direct Link form fields (never blocks submit). */
export function validateDirectFieldHint(varKey: string, rawValue: string): DirectFieldHintCode | null {
  const value = rawValue.trim();
  if (!value) return null;
  if (value.includes('{{') || value.includes('}}')) return null;

  if (DIRECT_PLACEHOLDER_RE.test(value)) {
    return 'placeholder';
  }
  if (DIRECT_TAX_CODE_KEY_RE.test(varKey)) {
    return DIRECT_TAX_CODE_VAL_RE.test(value.replace(/\s+/g, '')) ? null : 'taxCodeFormat';
  }
  if (DIRECT_CCCD_KEY_RE.test(varKey)) {
    return DIRECT_CCCD_VAL_RE.test(value.replace(/\s+/g, '')) ? null : 'cccdFormat';
  }
  if (DIRECT_PHONE_KEY_RE.test(varKey)) {
    return DIRECT_PHONE_VAL_RE.test(value.replace(/[\s.-]+/g, '')) ? null : 'phoneFormat';
  }
  if (DIRECT_AMOUNT_KEY_RE.test(varKey)) {
    const normalized = value.replace(/[\s,._](?=\d{3}(?:\D|$))/g, '').replace(/,/g, '.');
    if (!/^\d+(?:\.\d+)?$/.test(normalized)) return 'amountFormat';
    return /[1-9]/.test(normalized) ? null : 'amountFormat';
  }
  return null;
}

function isOtpRequiredError(error: unknown): error is PublicSignError {
  return (
    error instanceof PublicSignError &&
    (error.code === 'OTP_REQUIRED' || error.code === 'SIGN_OTP_REQUIRED' || error.code === 'SIGN_OTP_EMAIL_MISMATCH')
  );
}

export function extractInitialDirectToken(): string | null {
  const hadHash = typeof window !== 'undefined' && Boolean(window.location.hash);
  const fromHash = readSignTokenFromHash();
  if (hadHash) {
    scrubSignTokenHash();
  }
  if (fromHash) {
    rememberDirectSignToken(fromHash);
    return fromHash;
  }
  if (hadHash) {
    forgetDirectSignToken();
    return null;
  }
  return pendingDirectSignToken();
}

const DIRECT_NUMBER_VAL_RE = /^[0-9]+(?:\.[0-9]+)?$/;
const DIRECT_INTAKE_NUMBER_RE = /^-?[0-9]+(?:\.[0-9]+)?$/;
const DIRECT_INTAKE_PHONE_RE = /^[+0-9][0-9 \-().]{6,19}$/;
const DIRECT_INTAKE_DATE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

function isValidCalendarDate(value: string): boolean {
  if (!DIRECT_INTAKE_DATE_RE.test(value)) return false;
  const [yStr, mStr, dStr] = value.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export type DirectStartValidationErrorKey =
  | 'nameRequiredError'
  | 'emailRequiredError'
  | 'emailInvalidError'
  | 'mergeValuesRequiredError'
  | 'pdfFormRequiredError'
  | 'pdfFormNumberError'
  | 'intakeRequiredError'
  | 'intakeMaxLengthError'
  | 'intakeTaxCodeError'
  | 'intakeCccdError'
  | 'intakeEmailError'
  | 'intakePhoneError'
  | 'intakeNumberError'
  | 'intakeDateError'
  | 'intakeDropdownError'
  | 'intakeCheckboxError';

/** Evaluate single-level showWhen conditional visibility for an intake field. */
export function isDirectIntakeFieldVisible(
  field: SignDirectIntakeField,
  intakeValues?: Readonly<Record<string, string>> | undefined,
  schemaByKey?: ReadonlyMap<string, SignDirectIntakeField> | undefined,
): boolean {
  if (!field.showWhen) return true;
  const controllerKey = field.showWhen.key;
  const expected = field.showWhen.equals.trim();
  const rawVal =
    intakeValues && Object.hasOwn(intakeValues, controllerKey) ? intakeValues[controllerKey] : '';
  let actual = (typeof rawVal === 'string' ? rawVal : '').trim();
  if (!actual && schemaByKey?.get(controllerKey)?.type === 'checkbox') {
    actual = 'false';
  }
  return actual === expected;
}

export interface DirectIntakeSectionGroup {
  section: string | null;
  fields: SignDirectIntakeField[];
}

/** Group visible intake fields by optional section header while preserving first-seen order. */
export function groupDirectIntakeSections(
  fields: readonly SignDirectIntakeField[],
): DirectIntakeSectionGroup[] {
  const groups: DirectIntakeSectionGroup[] = [];
  const indexByKey = new Map<string, number>();
  for (const field of fields) {
    const cleanSection = field.section?.trim() ? field.section.trim() : null;
    const mapKey = cleanSection === null ? '__default__' : `sec:${cleanSection}`;
    const existingIdx = indexByKey.get(mapKey);
    if (existingIdx !== undefined) {
      groups[existingIdx]!.fields.push(field);
    } else {
      indexByKey.set(mapKey, groups.length);
      groups.push({ section: cleanSection, fields: [field] });
    }
  }
  return groups;
}

export function validateDirectStartForm(input: {
  name: string;
  email: string;
  emailRequired: boolean;
  mergeVariables?: readonly string[] | undefined;
  mergeValues?: Readonly<Record<string, string>> | undefined;
  formFields?: readonly SignDirectFormField[] | undefined;
  fieldValues?: Readonly<SignDirectFieldValues> | undefined;
  intakeSchema?: readonly SignDirectIntakeField[] | null | undefined;
  intakeValues?: Readonly<Record<string, string>> | undefined;
}):
  | {
      ok: true;
      name: string;
      email: string | null;
      mergeValues?: Record<string, string>;
      fieldValues?: SignDirectFieldValues;
      intakeValues?: Record<string, string>;
    }
  | {
      ok: false;
      errorKey: DirectStartValidationErrorKey;
      errorFieldKey?: string;
    } {
  const cleanName = input.name.trim();
  if (!cleanName || cleanName.length > 200) {
    return { ok: false, errorKey: 'nameRequiredError' };
  }
  const cleanEmail = input.email.trim().toLowerCase();
  if (!cleanEmail) {
    if (input.emailRequired) {
      return { ok: false, errorKey: 'emailRequiredError' };
    }
  } else if (cleanEmail.length > 254 || !SIMPLE_EMAIL_PATTERN.test(cleanEmail)) {
    return { ok: false, errorKey: 'emailInvalidError' };
  }

  let normalizedIntakeValues: Record<string, string> | undefined;
  const intakeKeys = new Set<string>();
  const hiddenIntakeKeys = new Set<string>();
  const mergeVarSet = new Set<string>(input.mergeVariables ?? []);
  if (input.intakeSchema && input.intakeSchema.length > 0) {
    const rawIntakeValues = input.intakeValues;
    const schemaByKey = new Map<string, SignDirectIntakeField>(
      input.intakeSchema.map((f) => [f.key, f]),
    );
    const out = Object.create(null) as Record<string, string>;
    for (const field of input.intakeSchema) {
      intakeKeys.add(field.key);
      // Strictly ignore/strip hidden conditional fields so stale values never leak into envelopes.
      if (!isDirectIntakeFieldVisible(field, rawIntakeValues, schemaByKey)) {
        hiddenIntakeKeys.add(field.key);
        continue;
      }
      const rawVal =
        rawIntakeValues && Object.hasOwn(rawIntakeValues, field.key) ? rawIntakeValues[field.key] : '';
      const val = (typeof rawVal === 'string' ? rawVal : '').trim();
      const maxLen = field.maxLength ?? 200;
      const effectivelyRequired = field.required || mergeVarSet.has(field.key);
      if (field.type === 'checkbox') {
        if (val && val !== 'true' && val !== 'false') {
          return { ok: false, errorKey: 'intakeCheckboxError', errorFieldKey: field.key };
        }
        if (effectivelyRequired && val !== 'true') {
          return { ok: false, errorKey: 'intakeRequiredError', errorFieldKey: field.key };
        }
        if (val) {
          Object.defineProperty(out, field.key, {
            value: val,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        continue;
      }
      if (!val) {
        if (effectivelyRequired) {
          return { ok: false, errorKey: 'intakeRequiredError', errorFieldKey: field.key };
        }
        continue;
      }
      if (field.type !== 'dropdown' && val.length > maxLen) {
        return { ok: false, errorKey: 'intakeMaxLengthError', errorFieldKey: field.key };
      }
      if (field.type === 'tax_code' && !DIRECT_TAX_CODE_VAL_RE.test(val)) {
        return { ok: false, errorKey: 'intakeTaxCodeError', errorFieldKey: field.key };
      }
      if (field.type === 'cccd' && !DIRECT_CCCD_VAL_RE.test(val)) {
        return { ok: false, errorKey: 'intakeCccdError', errorFieldKey: field.key };
      }
      if (field.type === 'email' && (val.length > 254 || !SIMPLE_EMAIL_PATTERN.test(val))) {
        return { ok: false, errorKey: 'intakeEmailError', errorFieldKey: field.key };
      }
      if (field.type === 'phone' && !DIRECT_INTAKE_PHONE_RE.test(val)) {
        return { ok: false, errorKey: 'intakePhoneError', errorFieldKey: field.key };
      }
      if (field.type === 'number' && !DIRECT_INTAKE_NUMBER_RE.test(val)) {
        return { ok: false, errorKey: 'intakeNumberError', errorFieldKey: field.key };
      }
      if (field.type === 'date' && !isValidCalendarDate(val)) {
        return { ok: false, errorKey: 'intakeDateError', errorFieldKey: field.key };
      }
      if (
        field.type === 'dropdown' &&
        !(field.options ?? []).some((opt) => opt.trim() === val)
      ) {
        return { ok: false, errorKey: 'intakeDropdownError', errorFieldKey: field.key };
      }
      Object.defineProperty(out, field.key, {
        value: val,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    normalizedIntakeValues = out;
  }

  if (input.mergeVariables && input.mergeVariables.length > 0) {
    const rawMergeValues = input.mergeValues;
    const normalizedMergeValues = Object.create(null) as Record<string, string>;
    for (const key of input.mergeVariables) {
      if (hiddenIntakeKeys.has(key)) {
        // Hidden conditional intake variable: omit from client payload; SQL fills '' server-side.
        continue;
      }
      const fromMerge =
        rawMergeValues && Object.hasOwn(rawMergeValues, key) ? rawMergeValues[key] : undefined;
      const fromIntake =
        normalizedIntakeValues && Object.hasOwn(normalizedIntakeValues, key)
          ? normalizedIntakeValues[key]
          : undefined;
      const rawVal =
        typeof fromMerge === 'string' && fromMerge.trim().length > 0 ? fromMerge : (fromIntake ?? '');
      const val = (typeof rawVal === 'string' ? rawVal : '').trim();
      if (!val || val.length > 500) {
        return { ok: false, errorKey: 'mergeValuesRequiredError' };
      }
      Object.defineProperty(normalizedMergeValues, key, {
        value: val,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return {
      ok: true,
      name: cleanName,
      email: cleanEmail || null,
      mergeValues: normalizedMergeValues,
      ...(normalizedIntakeValues ? { intakeValues: normalizedIntakeValues } : {}),
    };
  }
  if (input.formFields && input.formFields.length > 0) {
    const rawFieldValues = input.fieldValues;
    const normalizedFieldValues: SignDirectFieldValues = {};
    for (const field of input.formFields) {
      if (field.fieldKey && hiddenIntakeKeys.has(field.fieldKey)) {
        continue;
      }
      const entry =
        rawFieldValues && Object.hasOwn(rawFieldValues, field.id) ? rawFieldValues[field.id] : undefined;
      if (field.fieldType === 'checkbox') {
        if (entry?.valueChecked !== undefined && entry?.valueChecked !== null) {
          normalizedFieldValues[field.id] = { valueChecked: Boolean(entry.valueChecked) };
        }
      } else {
        const val = (typeof entry?.valueText === 'string' ? entry.valueText : '').trim();
        if (val) {
          if (field.fieldType === 'number' && !DIRECT_NUMBER_VAL_RE.test(val)) {
            return { ok: false, errorKey: 'pdfFormNumberError' };
          }
          normalizedFieldValues[field.id] = { valueText: val };
        }
      }
    }
    return {
      ok: true,
      name: cleanName,
      email: cleanEmail || null,
      fieldValues: normalizedFieldValues,
      ...(normalizedIntakeValues ? { intakeValues: normalizedIntakeValues } : {}),
    };
  }
  return {
    ok: true,
    name: cleanName,
    email: cleanEmail || null,
    ...(normalizedIntakeValues ? { intakeValues: normalizedIntakeValues } : {}),
  };
}

export function handoffDirectSigningToken(
  signingToken: string,
  navigate: (opts: { to: string; replace?: boolean }) => unknown,
  replaceLocation?: (url: string) => void,
): 'session' | 'hash_fallback' {
  forgetDirectSignToken();
  rememberSignToken(signingToken);
  if (pendingSignToken() === signingToken) {
    void navigate({ to: SIGN_PAGE_PATH, replace: true });
    return 'session';
  }
  const fallbackUrl = buildSigningUrl(signingToken);
  if (replaceLocation) {
    replaceLocation(fallbackUrl);
  } else if (typeof window !== 'undefined') {
    window.location.replace(fallbackUrl);
  }
  return 'hash_fallback';
}

export interface SignDirectCompletedViewProps {
  viewState: DirectCompletedView;
  onPrint?: (() => void) | undefined;
}

export function SignDirectCompletedView({ viewState, onPrint }: SignDirectCompletedViewProps) {
  return (
    <div className="w-full min-w-0 space-y-4" data-testid="sign-direct-completed">
      <PostSignReceiptCard
        receipt={{
          title: viewState.title,
          orgName: viewState.orgName,
          status: viewState.status,
          signerRole: viewState.signerRole,
          signerName: viewState.signerName,
          roleLabel: viewState.roleLabel,
          completedAt: viewState.completedAt,
          hasSealedPdf: viewState.hasSealedPdf,
          hasCertificate: viewState.hasCertificate,
          sealedSha256: viewState.sealedSha256,
          hasCountersigner: viewState.hasCountersigner,
          countersignerRoleLabel: viewState.countersignerRoleLabel,
          signers: viewState.signers,
        }}
        onPrint={onPrint}
      />
    </div>
  );
}

export interface SignDirectOtpCardProps {
  viewState: DirectOtpView;
  email: string;
  otpCode: string;
  otpSent: boolean;
  maskedEmail: string | null;
  otpSending: boolean;
  otpVerifying: boolean;
  otpLocked: boolean;
  otpError: string | null;
  onEmailChange: (value: string) => void;
  onOtpCodeChange: (value: string) => void;
  onRequestOtp: () => void;
  onVerifyOtp: (event: React.FormEvent<HTMLFormElement>) => void;
}

export function SignDirectOtpCard({
  viewState,
  email,
  otpCode,
  otpSent,
  maskedEmail,
  otpSending,
  otpVerifying,
  otpLocked,
  otpError,
  onEmailChange,
  onOtpCodeChange,
  onRequestOtp,
  onVerifyOtp,
}: SignDirectOtpCardProps) {
  const t = useTranslations('sign.direct');
  const tBulkPublic = useTranslations('sign.bulkPublicV2');
  const emailValid = SIMPLE_EMAIL_PATTERN.test(email.trim());
  const ctaBrand = getBrandedCtaAttributes(viewState.branding);

  return (
    <Card className="mx-auto max-w-md" data-testid="sign-direct-otp">
      <CardHeader className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline">
            {viewState.signerRole === 'approver' ? t('roleBadgeApprover') : t('roleBadgeSigner')}
          </Badge>
          {viewState.roleLabel ? (
            <span className="text-xs font-medium text-muted-foreground">{viewState.roleLabel}</span>
          ) : null}
          {viewState.orgName ? (
            <span className="text-xs text-muted-foreground">· {viewState.orgName}</span>
          ) : null}
        </div>
        <CardTitle className="text-lg leading-snug">{viewState.title}</CardTitle>
        <CardDescription>{t('otpHint')}</CardDescription>
        <p
          className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
          data-testid="sign-public-trust-badge"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="size-3.5 shrink-0 text-primary"
            aria-hidden="true"
          >
            <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
            <path d="m9 12 2 2 4-4" />
          </svg>
          <span>{tBulkPublic('publicTrustBadge')}</span>
        </p>
      </CardHeader>
      <CardContent className="space-y-4">
        {otpSent && !otpError ? (
          <p
            className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground"
            role="status"
            data-testid="direct-otp-sent-notice"
          >
            {t('otpSentHint', { email: maskedEmail ?? email.trim() })}
          </p>
        ) : null}
        {otpError ? <ErrorText>{otpError}</ErrorText> : null}

        <div className="space-y-2">
          <Label htmlFor="direct-otp-email">{t('otpEmailLabel')}</Label>
          <Input
            id="direct-otp-email"
            type="email"
            inputMode="email"
            autoComplete="email"
            placeholder={t('otpEmailPlaceholder')}
            value={email}
            onChange={(e) => onEmailChange(e.target.value)}
            className="min-h-11"
            data-testid="direct-otp-email-input"
          />
          <Button
            type="button"
            variant="outline"
            className="min-h-11 w-full"
            disabled={!emailValid}
            loading={otpSending}
            onClick={onRequestOtp}
            data-testid="direct-otp-request-btn"
          >
            {otpSent ? t('otpResend') : t('otpSend')}
          </Button>
        </div>

        <form onSubmit={onVerifyOtp} className="space-y-3 border-t pt-3">
          <div className="space-y-1.5">
            <Label htmlFor="direct-otp-code">{t('otpCodeLabel')}</Label>
            <Input
              id="direct-otp-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={otpCode}
              disabled={otpLocked}
              onChange={(e) => onOtpCodeChange(e.target.value)}
              className="min-h-11 text-center font-mono text-lg tracking-widest"
              data-testid="direct-otp-code-input"
            />
          </div>
          <Button
            type="submit"
            className={cn('min-h-11 w-full', ctaBrand.className)}
            style={ctaBrand.style}
            {...(ctaBrand['data-sign-branded-cta'] ? { 'data-sign-branded-cta': ctaBrand['data-sign-branded-cta'] } : {})}
            disabled={!emailValid || otpLocked || otpCode.trim().length < 6}
            loading={otpVerifying}
            data-testid="direct-otp-verify-btn"
          >
            {t('otpVerifyButton')}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

export interface SignDirectReadyViewProps {
  viewState: DirectReadyView;
  name: string;
  email: string;
  mergeValues?: Readonly<Record<string, string>> | undefined;
  intakeValues?: Readonly<Record<string, string>> | undefined;
  intakeFieldErrorKey?: string | null | undefined;
  starting: boolean;
  startError: string | null;
  pdfBytes: Uint8Array | null;
  loadingPdf: boolean;
  pdfError: string | null;
  pageNumber: number;
  scale: number;
  onNameChange: (value: string) => void;
  onEmailChange: (value: string) => void;
  onMergeValueChange?: ((key: string, value: string) => void) | undefined;
  onIntakeValueChange?: ((key: string, value: string) => void) | undefined;
  fieldValues?: Readonly<SignDirectFieldValues> | undefined;
  onFieldValueChange?:
    | ((fieldId: string, next: { valueText?: string | null; valueChecked?: boolean | null }) => void)
    | undefined;
  onPageChange: (page: number) => void;
  onScaleChange: (scale: number) => void;
  onStart: (event: React.FormEvent<HTMLFormElement>) => void;
}

export function SignDirectReadyView({
  viewState,
  name,
  email,
  mergeValues,
  intakeValues,
  intakeFieldErrorKey,
  starting,
  startError,
  pdfBytes,
  loadingPdf,
  pdfError,
  pageNumber,
  scale,
  onNameChange,
  onEmailChange,
  onMergeValueChange,
  onIntakeValueChange,
  fieldValues,
  onFieldValueChange,
  onPageChange,
  onScaleChange,
  onStart,
}: SignDirectReadyViewProps) {
  const t = useTranslations('sign.direct');
  const tCeremony = useTranslations('sign.ceremony');
  const tBulkPublic = useTranslations('sign.bulkPublicV2');
  const isApprover = viewState.signerRole === 'approver';
  const emailLocked = Boolean(viewState.otpVerified && viewState.verifiedEmail);
  const intakeSchema = useMemo(() => viewState.intakeSchema ?? [], [viewState.intakeSchema]);
  const intakeSchemaByKey = useMemo(
    () => new Map<string, SignDirectIntakeField>(intakeSchema.map((f) => [f.key, f])),
    [intakeSchema],
  );
  const visibleIntakeFields = useMemo(
    () => intakeSchema.filter((field) => isDirectIntakeFieldVisible(field, intakeValues, intakeSchemaByKey)),
    [intakeSchema, intakeValues, intakeSchemaByKey],
  );
  const groupedIntakeSections = useMemo(
    () => groupDirectIntakeSections(visibleIntakeFields),
    [visibleIntakeFields],
  );
  const intakeKeySet = useMemo(() => new Set(intakeSchema.map((f) => f.key)), [intakeSchema]);
  const mergeVarSet = useMemo(() => new Set(viewState.mergeVariables ?? []), [viewState.mergeVariables]);
  const mergeVars = useMemo(
    () => (viewState.mergeVariables ?? []).filter((varKey) => !intakeKeySet.has(varKey)),
    [viewState.mergeVariables, intakeKeySet],
  );
  const formFields = useMemo(
    () =>
      (viewState.mergeVariables ?? []).length === 0
        ? (viewState.formFields ?? []).filter(
            (f) =>
              (f.fieldType !== 'text' && f.fieldType !== 'date' && f.fieldType !== 'number') ||
              !f.fieldKey ||
              !intakeKeySet.has(f.fieldKey),
          )
        : [],
    [viewState.mergeVariables, viewState.formFields, intakeKeySet],
  );
  const ctaBrand = getBrandedCtaAttributes(viewState.branding);
  const [touchedFields, setTouchedFields] = useState<Record<string, boolean>>({});
  const [mobilePdfOpen, setMobilePdfOpen] = useState(false);
  const [activeNavFieldId, setActiveNavFieldId] = useState<string | null>(null);
  const [highlightedFieldId, setHighlightedFieldId] = useState<string | null>(null);
  const [fieldNavAnnouncement, setFieldNavAnnouncement] = useState('');

  const effectiveEmailValue =
    emailLocked && viewState.verifiedEmail ? viewState.verifiedEmail : email;

  const { directNavFields, blockingNavFields, directNavAnswers } = useMemo(() => {
    const navFields: PublicSignNavField[] = [];
    const blockingFields: PublicSignNavField[] = [];
    const navAnswers: Record<string, CeremonyFieldAnswer> = {};
    let seq = 0;

    const nameField: PublicSignNavField = {
      id: 'direct-recipient-name',
      fieldType: 'text',
      required: true,
      pageNumber: 1,
      yNorm: (seq += 1),
      xNorm: 0,
      label: t('nameLabel'),
    };
    navFields.push(nameField);
    blockingFields.push(nameField);
    navAnswers['direct-recipient-name'] = { valueText: name };

    if (viewState.emailRequired) {
      const emailField: PublicSignNavField = {
        id: 'direct-recipient-email',
        fieldType: 'text',
        required: true,
        pageNumber: 1,
        yNorm: (seq += 1),
        xNorm: 0,
        label: t('emailLabel'),
      };
      navFields.push(emailField);
      blockingFields.push(emailField);
      navAnswers['direct-recipient-email'] = { valueText: effectiveEmailValue };
    }

    visibleIntakeFields.forEach((field) => {
      const inputId = `direct-intake-${field.key}`;
      const effectivelyRequired = field.required || mergeVarSet.has(field.key);
      const mappedType =
        field.type === 'date'
          ? 'date'
          : field.type === 'number'
            ? 'number'
            : field.type === 'checkbox'
              ? 'checkbox'
              : field.type === 'dropdown'
                ? 'dropdown'
                : 'text';
      const item: PublicSignNavField = {
        id: inputId,
        fieldType: mappedType,
        required: effectivelyRequired,
        pageNumber: 1,
        yNorm: (seq += 1),
        xNorm: 0,
        label: field.label,
        ...(field.type === 'dropdown' && field.options ? { options: field.options } : {}),
      };
      navFields.push(item);
      blockingFields.push(item);
      const currentVal =
        intakeValues && Object.hasOwn(intakeValues, field.key) ? (intakeValues[field.key] ?? '') : '';
      navAnswers[inputId] =
        field.type === 'checkbox'
          ? { valueChecked: currentVal === 'true' }
          : { valueText: currentVal };
    });

    mergeVars.forEach((varKey) => {
      const inputId = `direct-merge-var-${varKey}`;
      const item: PublicSignNavField = {
        id: inputId,
        fieldType: 'text',
        required: true,
        pageNumber: 1,
        yNorm: (seq += 1),
        xNorm: 0,
        label: formatDirectMergeVarLabel(varKey),
      };
      navFields.push(item);
      blockingFields.push(item);
      const currentVal =
        mergeValues && Object.hasOwn(mergeValues, varKey) ? (mergeValues[varKey] ?? '') : '';
      navAnswers[inputId] = { valueText: currentVal };
    });

    formFields.forEach((field) => {
      const inputId = `direct-form-field-${field.id}`;
      navFields.push({
        id: inputId,
        fieldType: field.fieldType,
        required: Boolean(field.required),
        pageNumber: 1,
        yNorm: (seq += 1),
        xNorm: 0,
        label: field.label || formatDirectMergeVarLabel(field.fieldKey || field.fieldType),
        ...(field.options ? { options: field.options } : {}),
      });
      const entry =
        fieldValues && Object.hasOwn(fieldValues, field.id) ? fieldValues[field.id] : undefined;
      navAnswers[inputId] = {
        ...(entry?.valueText !== undefined && entry.valueText !== null ? { valueText: entry.valueText } : {}),
        ...(entry?.valueChecked !== undefined && entry.valueChecked !== null
          ? { valueChecked: Boolean(entry.valueChecked) }
          : {}),
      };
    });

    return {
      directNavFields: navFields,
      blockingNavFields: blockingFields,
      directNavAnswers: navAnswers,
    };
  }, [
    t,
    name,
    viewState.emailRequired,
    effectiveEmailValue,
    visibleIntakeFields,
    mergeVarSet,
    intakeValues,
    mergeVars,
    mergeValues,
    formFields,
    fieldValues,
  ]);

  const directProgress = useMemo(
    () => getRequiredFieldProgress(directNavFields, directNavAnswers),
    [directNavFields, directNavAnswers],
  );
  const blockingDirectProgress = useMemo(
    () => getRequiredFieldProgress(blockingNavFields, directNavAnswers),
    [blockingNavFields, directNavAnswers],
  );

  const jumpToDirectField = useCallback((target: PublicSignNavField) => {
    setActiveNavFieldId(target.id);
    const el = document.getElementById(target.id);
    if (el) {
      el.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      el.focus?.();
      setHighlightedFieldId(target.id);
      return;
    }
    const radioFirst = document.getElementById(`${target.id}-opt-0`);
    if (radioFirst) {
      radioFirst.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      radioFirst.focus?.();
    }
    setHighlightedFieldId(target.id);
  }, []);

  const handleJumpToNextDirectField = useCallback(() => {
    const nextField = findNextIncompleteField(directNavFields, directNavAnswers, activeNavFieldId);
    if (!nextField) return;
    jumpToDirectField(nextField);
    setFieldNavAnnouncement(
      tCeremony('jumpNextRequiredAnnouncement', {
        label: nextField.label || nextField.id,
        page: String(nextField.pageNumber),
        remaining: String(directProgress.remaining),
      }),
    );
  }, [directNavFields, directNavAnswers, activeNavFieldId, jumpToDirectField, tCeremony, directProgress.remaining]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isAltNShortcut(event)) return;
      if (directProgress.remaining === 0) return;
      event.preventDefault();
      handleJumpToNextDirectField();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [directProgress.remaining, handleJumpToNextDirectField]);

  const handleDirectFormSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    if (blockingDirectProgress.remaining > 0 && blockingDirectProgress.firstIncompleteField) {
      jumpToDirectField(blockingDirectProgress.firstIncompleteField);
      setFieldNavAnnouncement(
        tCeremony('submitMissingAnnouncement', { count: String(blockingDirectProgress.remaining) }),
      );
    }
    onStart(event);
  };

  const markFieldTouched = (key: string) => {
    setHighlightedFieldId(null);
    setTouchedFields((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
  };

  return (
    <div className="space-y-4" data-testid="sign-direct-ready">
      <Stepper
        ariaLabel={t('stepperAriaLabel')}
        currentStep={0}
        steps={[
          { id: 'fill-info', label: t('stepFillInfo') },
          { id: 'review-sign', label: t('stepReviewAndSign') },
        ]}
        className="rounded-xl border border-border/80 bg-card px-3.5 py-2 shadow-sm"
        data-testid="sign-direct-stepper"
      />

      <Card>
        <CardHeader className="space-y-2 pb-3">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">
              {isApprover ? t('roleBadgeApprover') : t('roleBadgeSigner')}
            </Badge>
            {viewState.roleLabel ? (
              <span className="text-xs font-medium text-muted-foreground">{viewState.roleLabel}</span>
            ) : null}
            {viewState.orgName ? (
              <span className="text-xs text-muted-foreground">· {viewState.orgName}</span>
            ) : null}
            {emailLocked && viewState.verifiedEmail ? (
              <Badge variant="secondary" data-testid="direct-verified-email-badge">
                {t('verifiedEmailBadge', { email: viewState.verifiedEmail })}
              </Badge>
            ) : null}
          </div>
          <CardTitle className="text-xl leading-snug">{viewState.title}</CardTitle>
          {viewState.description ? <CardDescription>{viewState.description}</CardDescription> : null}
          <p
            className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
            data-testid="sign-public-trust-badge"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="size-3.5 shrink-0 text-primary"
              aria-hidden="true"
            >
              <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
              <path d="m9 12 2 2 4-4" />
            </svg>
            <span>{tBulkPublic('publicTrustBadge')}</span>
          </p>
        </CardHeader>
        {viewState.message ? (
          <CardContent className="pt-0">
            <div className="rounded-md border bg-muted/40 px-3 py-2.5 text-sm">
              <p className="mb-0.5 text-xs font-medium text-muted-foreground">{t('senderMessageLabel')}</p>
              <p className="whitespace-pre-line text-foreground">{viewState.message}</p>
            </div>
          </CardContent>
        ) : null}
      </Card>

      {viewState.sharedSummary ? (
        <CounterpartySummaryBanner
          sharedSummary={viewState.sharedSummary}
          pageCount={viewState.pageCount}
          onJumpToPage={onPageChange}
        />
      ) : null}

      {directProgress.total > 0 ? (
        <div
          className="sticky top-2 z-20 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-card/95 px-3 py-2 shadow-sm backdrop-blur sm:px-4"
          data-testid="direct-field-nav-bar"
        >
          <Badge
            variant={directProgress.isComplete ? 'success' : 'secondary'}
            className="shrink-0 tabular-nums"
            data-testid="direct-required-progress-pill"
          >
            {tCeremony('requiredProgressPill', {
              completed: String(directProgress.completed),
              total: String(directProgress.total),
            })}
          </Badge>
          {directProgress.remaining > 0 ? (
            <Button
              type="button"
              size="sm"
              className="min-h-11 shrink-0"
              aria-keyshortcuts="Alt+N"
              onClick={handleJumpToNextDirectField}
              data-testid="direct-jump-next-required"
            >
              {tCeremony('jumpNextRequiredButton')}
            </Button>
          ) : (
            <Badge variant="success" className="shrink-0">
              {tCeremony('allDoneBadge')}
            </Badge>
          )}
        </div>
      ) : null}

      <p
        role="status"
        aria-live="polite"
        className="sr-only"
        data-testid="direct-field-nav-status"
      >
        {fieldNavAnnouncement}
      </p>

      <div className="grid gap-4 lg:grid-cols-12 lg:items-start">
        <Card className="lg:col-span-7">
          <CardHeader className="pb-3">
            <CardTitle className="text-base">{t('recipientCardTitle')}</CardTitle>
            <CardDescription>
              {isApprover ? t('recipientCardHintApprover') : t('recipientCardHintSigner')}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleDirectFormSubmit} className="space-y-4" data-testid="sign-direct-start-form">
              {startError ? <ErrorText>{startError}</ErrorText> : null}

              <div className="grid gap-3 sm:grid-cols-2">
                <div
                  className={cn(
                    'space-y-1.5 rounded-md',
                    highlightedFieldId === 'direct-recipient-name' ? 'ring-2 ring-primary ring-offset-2' : '',
                  )}
                >
                  <Label htmlFor="direct-recipient-name">{t('nameLabel')}</Label>
                  <Input
                    id="direct-recipient-name"
                    autoComplete="name"
                    maxLength={200}
                    placeholder={t('namePlaceholder')}
                    value={name}
                    onBlur={() => markFieldTouched('__name__')}
                    onChange={(e) => onNameChange(e.target.value)}
                    className="min-h-11"
                    data-testid="direct-recipient-name-input"
                  />
                  {touchedFields['__name__'] && validateDirectFieldHint('name', name) === 'placeholder' ? (
                    <p
                      className="text-xs text-warning"
                      role="status"
                      data-testid="direct-recipient-name-hint"
                    >
                      {t('fieldHints.placeholder')}
                    </p>
                  ) : null}
                </div>

                <div
                  className={cn(
                    'space-y-1.5 rounded-md',
                    highlightedFieldId === 'direct-recipient-email' ? 'ring-2 ring-primary ring-offset-2' : '',
                  )}
                >
                  <Label htmlFor="direct-recipient-email">
                    {viewState.emailRequired ? t('emailLabel') : t('emailOptionalLabel')}
                  </Label>
                  <Input
                    id="direct-recipient-email"
                    type="email"
                    inputMode="email"
                    autoComplete="email"
                    maxLength={254}
                    placeholder={t('emailPlaceholder')}
                    value={emailLocked && viewState.verifiedEmail ? viewState.verifiedEmail : email}
                    readOnly={emailLocked}
                    disabled={emailLocked}
                    onBlur={() => markFieldTouched('__email__')}
                    onChange={(e) => {
                      markFieldTouched('__email__');
                      onEmailChange(e.target.value);
                    }}
                    className="min-h-11"
                    data-testid="direct-recipient-email-input"
                  />
                </div>
              </div>

              {viewState.hasCountersigner ? (
                <div
                  className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                  data-testid="direct-countersigner-banner"
                >
                  {viewState.countersignerRoleLabel
                    ? t('countersignHintWithRole', { role: viewState.countersignerRoleLabel })
                    : t('countersignHintGeneric')}
                </div>
              ) : null}

              {groupedIntakeSections.length > 0 ? (
                <div
                  className="min-w-0 space-y-3 rounded-lg border border-border bg-muted/20 p-3.5"
                  data-testid="direct-intake-form-section"
                >
                  <div className="space-y-0.5">
                    <p className="text-sm font-medium text-foreground">{t('intakeHeading')}</p>
                    <p className="text-xs text-muted-foreground">{t('intakeHint')}</p>
                  </div>
                  <div className="space-y-3">
                    {groupedIntakeSections.map((group, groupIdx) => {
                      const sectionFields = (
                        <div className="grid gap-3 sm:grid-cols-2">
                          {group.fields.map((field) => {
                            const inputId = `direct-intake-${field.key}`;
                            const errId = `${inputId}-error`;
                            const currentVal =
                              intakeValues && Object.hasOwn(intakeValues, field.key)
                                ? (intakeValues[field.key] ?? '')
                                : '';
                            const isInvalid = Boolean(startError && intakeFieldErrorKey === field.key);
                            const effectivelyRequired = field.required || mergeVarSet.has(field.key);

                            if (field.type === 'checkbox') {
                              return (
                                <div
                                  key={field.key}
                                  className={cn(
                                    'space-y-1 rounded-md sm:col-span-2',
                                    highlightedFieldId === inputId ? 'ring-2 ring-primary ring-offset-2' : undefined,
                                  )}
                                >
                                  <div className="flex min-h-11 items-center gap-2.5 rounded-md border border-border bg-background px-3 py-2">
                                    <Checkbox
                                      id={inputId}
                                      checked={currentVal === 'true'}
                                      aria-required={effectivelyRequired || undefined}
                                      aria-invalid={isInvalid || undefined}
                                      aria-describedby={isInvalid ? errId : undefined}
                                      onCheckedChange={(checked) => {
                                        markFieldTouched(`intake:${field.key}`);
                                        onIntakeValueChange?.(field.key, checked === true ? 'true' : 'false');
                                      }}
                                      data-testid={`direct-intake-input-${field.key}`}
                                    />
                                    <Label htmlFor={inputId} className="cursor-pointer text-sm font-normal">
                                      {field.label}
                                      {effectivelyRequired ? (
                                        <span className="ml-0.5 text-destructive" aria-hidden="true">*</span>
                                      ) : null}
                                    </Label>
                                  </div>
                                  {isInvalid ? (
                                    <p id={errId} className="text-xs text-destructive" role="alert">
                                      {startError}
                                    </p>
                                  ) : null}
                                </div>
                              );
                            }

                            if (field.type === 'dropdown') {
                              const opts = field.options ?? [];
                              return (
                                <div
                                  key={field.key}
                                  className={cn(
                                    'space-y-1.5 rounded-md',
                                    highlightedFieldId === inputId ? 'ring-2 ring-primary ring-offset-2' : undefined,
                                  )}
                                >
                                  <Label htmlFor={inputId}>
                                    {field.label}
                                    {effectivelyRequired ? (
                                      <span className="ml-0.5 text-destructive" aria-hidden="true">*</span>
                                    ) : null}
                                  </Label>
                                  <NativeSelect
                                    id={inputId}
                                    value={currentVal}
                                    aria-required={effectivelyRequired || undefined}
                                    aria-invalid={isInvalid || undefined}
                                    aria-describedby={isInvalid ? errId : undefined}
                                    onBlur={() => markFieldTouched(`intake:${field.key}`)}
                                    onChange={(e) => {
                                      markFieldTouched(`intake:${field.key}`);
                                      onIntakeValueChange?.(field.key, e.target.value);
                                    }}
                                    className="min-h-11 w-full [&_select]:min-h-11"
                                    data-testid={`direct-intake-input-${field.key}`}
                                  >
                                    <option value="">{t('intakeSelectPlaceholder')}</option>
                                    {opts.map((opt) => (
                                      <option key={opt} value={opt}>
                                        {opt}
                                      </option>
                                    ))}
                                  </NativeSelect>
                                  {isInvalid ? (
                                    <p id={errId} className="text-xs text-destructive" role="alert">
                                      {startError}
                                    </p>
                                  ) : null}
                                </div>
                              );
                            }

                            const hintCode =
                              !isInvalid && (touchedFields[`intake:${field.key}`] || currentVal.trim().length > 0)
                                ? validateDirectFieldHint(
                                    field.type === 'tax_code'
                                      ? 'tax_code'
                                      : field.type === 'cccd'
                                        ? 'cccd'
                                        : field.type === 'phone'
                                          ? 'phone'
                                          : field.key,
                                    currentVal,
                                  )
                                : null;
                            const inputType =
                              field.type === 'email'
                                ? 'email'
                                : field.type === 'phone'
                                  ? 'tel'
                                  : field.type === 'date'
                                    ? 'date'
                                    : 'text';
                            const inputMode =
                              field.type === 'email'
                                ? 'email'
                                : field.type === 'phone'
                                  ? 'tel'
                                  : field.type === 'number'
                                    ? 'decimal'
                                    : field.type === 'cccd' || field.type === 'tax_code'
                                      ? 'numeric'
                                      : undefined;
                            const isIdentifierField =
                              field.type === 'cccd' || field.type === 'tax_code' || field.type === 'email';
                            return (
                              <div
                                key={field.key}
                                className={cn(
                                  'space-y-1.5 rounded-md',
                                  field.type === 'address' ? 'sm:col-span-2' : undefined,
                                  highlightedFieldId === inputId ? 'ring-2 ring-primary ring-offset-2' : undefined,
                                )}
                              >
                                <Label htmlFor={inputId}>
                                  {field.label}
                                  {effectivelyRequired ? (
                                    <span className="ml-0.5 text-destructive" aria-hidden="true">*</span>
                                  ) : null}
                                </Label>
                                <Input
                                  id={inputId}
                                  type={inputType}
                                  inputMode={inputMode}
                                  autoCorrect={isIdentifierField ? 'off' : undefined}
                                  autoCapitalize={isIdentifierField ? 'none' : undefined}
                                  spellCheck={isIdentifierField ? false : undefined}
                                  maxLength={field.maxLength ?? 200}
                                  placeholder={field.placeholder ?? undefined}
                                  value={currentVal}
                                  aria-required={effectivelyRequired || undefined}
                                  aria-invalid={isInvalid || undefined}
                                  aria-describedby={isInvalid ? errId : undefined}
                                  onBlur={() => markFieldTouched(`intake:${field.key}`)}
                                  onChange={(e) => {
                                    markFieldTouched(`intake:${field.key}`);
                                    onIntakeValueChange?.(field.key, e.target.value);
                                  }}
                                  className="min-h-11"
                                  data-testid={`direct-intake-input-${field.key}`}
                                />
                                {isInvalid ? (
                                  <p id={errId} className="text-xs text-destructive" role="alert">
                                    {startError}
                                  </p>
                                ) : hintCode ? (
                                  <p
                                    className="text-xs text-warning"
                                    role="status"
                                    data-testid={`direct-intake-hint-${field.key}`}
                                  >
                                    {t(`fieldHints.${hintCode}`)}
                                  </p>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                      );

                      if (group.section) {
                        return (
                          <fieldset
                            key={`sec-${group.section}-${groupIdx}`}
                            className="min-w-0 space-y-2.5 rounded-lg border border-border bg-card p-3"
                            data-testid="direct-intake-section-card"
                          >
                            <legend className="max-w-full px-1 text-xs font-semibold text-foreground [overflow-wrap:anywhere]">
                              {group.section}
                            </legend>
                            {sectionFields}
                          </fieldset>
                        );
                      }

                      return (
                        <div key={`default-sec-${groupIdx}`} data-testid="direct-intake-section-default">
                          {sectionFields}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {mergeVars.length > 0 ? (
                <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3.5" data-testid="direct-merge-vars-section">
                  <div className="space-y-0.5">
                    <p className="text-sm font-medium text-foreground">{t('mergeVarsHeading')}</p>
                    <p className="text-xs text-muted-foreground">{t('mergeVarsHint')}</p>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    {mergeVars.map((varKey) => {
                      const inputId = `direct-merge-var-${varKey}`;
                      const currentVal =
                        mergeValues && Object.hasOwn(mergeValues, varKey) ? (mergeValues[varKey] ?? '') : '';
                      const hintCode =
                        touchedFields[varKey] || currentVal.trim().length > 0
                          ? validateDirectFieldHint(varKey, currentVal)
                          : null;
                      const humanLabel = formatDirectMergeVarLabel(varKey);
                      return (
                        <div
                          key={varKey}
                          className={cn(
                            'space-y-1.5 rounded-md',
                            highlightedFieldId === inputId ? 'ring-2 ring-primary ring-offset-2' : undefined,
                          )}
                        >
                          <Label htmlFor={inputId} className="flex items-baseline justify-between gap-2">
                            <span className="truncate">{humanLabel}</span>
                            {humanLabel.toLowerCase() !== varKey.toLowerCase() ? (
                              <span className="shrink-0 font-mono text-xs font-normal text-muted-foreground">
                                {varKey}
                              </span>
                            ) : null}
                          </Label>
                          <Input
                            id={inputId}
                            maxLength={500}
                            value={currentVal}
                            onBlur={() => markFieldTouched(varKey)}
                            onChange={(e) => {
                              markFieldTouched(varKey);
                              onMergeValueChange?.(varKey, e.target.value);
                            }}
                            className="min-h-11"
                            data-testid={`direct-merge-var-${varKey}`}
                          />
                          {hintCode ? (
                            <p
                              className="text-xs text-warning"
                              role="status"
                              data-testid={`direct-merge-hint-${varKey}`}
                            >
                              {t(`fieldHints.${hintCode}`)}
                            </p>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {formFields.length > 0 ? (
                <div
                  className="space-y-3 rounded-lg border border-border bg-muted/20 p-3.5"
                  data-testid="direct-pdf-form-fields"
                >
                  <div className="space-y-0.5">
                    <p className="text-sm font-medium text-foreground">
                      {t('pdfFormTitle', { count: String(formFields.length) })}
                    </p>
                    <p className="text-xs text-muted-foreground">{t('pdfFormSubtitle')}</p>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    {formFields.map((field) => {
                      const inputId = `direct-form-field-${field.id}`;
                      const entry =
                        fieldValues && Object.hasOwn(fieldValues, field.id) ? fieldValues[field.id] : undefined;
                      const currentText = entry?.valueText ?? '';
                      const currentChecked = Boolean(entry?.valueChecked);
                      const labelText = field.label || formatDirectMergeVarLabel(field.fieldKey || field.fieldType);
                      const hintKey = field.fieldKey || field.label || '';
                      const hintCode =
                        field.fieldType !== 'checkbox' &&
                        field.fieldType !== 'dropdown' &&
                        field.fieldType !== 'radio' &&
                        (touchedFields[field.id] || currentText.trim().length > 0)
                          ? validateDirectFieldHint(hintKey, currentText)
                          : null;

                      if (field.fieldType === 'checkbox') {
                        return (
                          <div
                            key={field.id}
                            className={cn(
                              'flex items-center gap-2.5 rounded-md border border-border bg-background px-3 py-2 sm:col-span-2 max-md:min-h-11',
                              highlightedFieldId === inputId ? 'ring-2 ring-primary ring-offset-2' : undefined,
                            )}
                          >
                            <Checkbox
                              id={inputId}
                              checked={currentChecked}
                              onCheckedChange={(checked) => {
                                markFieldTouched(field.id);
                                onFieldValueChange?.(field.id, { valueChecked: Boolean(checked) });
                              }}
                              data-testid={`direct-form-field-${field.id}`}
                            />
                            <Label htmlFor={inputId} className="cursor-pointer text-sm font-normal">
                              {labelText}
                              {field.required ? <span className="ml-0.5 text-destructive">*</span> : null}
                            </Label>
                          </div>
                        );
                      }

                      if (field.fieldType === 'dropdown') {
                        const opts = field.options ?? [];
                        return (
                          <div
                            key={field.id}
                            className={cn(
                              'space-y-1.5 rounded-md',
                              highlightedFieldId === inputId ? 'ring-2 ring-primary ring-offset-2' : undefined,
                            )}
                          >
                            <Label htmlFor={inputId}>
                              {labelText}
                              {field.required ? <span className="ml-0.5 text-destructive">*</span> : null}
                            </Label>
                            <NativeSelect
                              id={inputId}
                              value={currentText}
                              onBlur={() => markFieldTouched(field.id)}
                              onChange={(e) => {
                                markFieldTouched(field.id);
                                onFieldValueChange?.(field.id, { valueText: e.target.value });
                              }}
                              className="w-full max-md:min-h-11"
                              data-testid={`direct-form-field-${field.id}`}
                            >
                              <option value="">{t('pdfFormSelectPlaceholder')}</option>
                              {opts.map((opt) => (
                                <option key={opt} value={opt}>
                                  {opt}
                                </option>
                              ))}
                            </NativeSelect>
                          </div>
                        );
                      }

                      if (field.fieldType === 'radio') {
                        const opts = field.options ?? [];
                        return (
                          <fieldset
                            key={field.id}
                            className={cn(
                              'space-y-1.5 rounded-md sm:col-span-2',
                              highlightedFieldId === inputId ? 'ring-2 ring-primary ring-offset-2' : undefined,
                            )}
                            data-testid={`direct-form-field-${field.id}`}
                          >
                            <legend className="text-sm font-medium leading-none">
                              {labelText}
                              {field.required ? <span className="ml-0.5 text-destructive">*</span> : null}
                            </legend>
                            <div className="flex flex-wrap gap-2 pt-1">
                              {opts.map((opt, idx) => {
                                const radioId = `${inputId}-opt-${idx}`;
                                return (
                                  <label
                                    key={opt}
                                    htmlFor={radioId}
                                    className="flex cursor-pointer items-center gap-2 rounded-md border border-border bg-background px-3 py-2 text-sm max-md:min-h-11"
                                  >
                                    <input
                                      id={radioId}
                                      type="radio"
                                      name={inputId}
                                      value={opt}
                                      checked={currentText === opt}
                                      onChange={() => {
                                        markFieldTouched(field.id);
                                        onFieldValueChange?.(field.id, { valueText: opt });
                                      }}
                                      className="size-4 accent-primary"
                                    />
                                    <span>{opt}</span>
                                  </label>
                                );
                              })}
                            </div>
                          </fieldset>
                        );
                      }

                      return (
                        <div
                          key={field.id}
                          className={cn(
                            'space-y-1.5 rounded-md',
                            highlightedFieldId === inputId ? 'ring-2 ring-primary ring-offset-2' : undefined,
                          )}
                        >
                          <Label htmlFor={inputId}>
                            {labelText}
                            {field.required ? <span className="ml-0.5 text-destructive">*</span> : null}
                          </Label>
                          <Input
                            id={inputId}
                            type={field.fieldType === 'date' ? 'date' : 'text'}
                            inputMode={field.fieldType === 'number' ? 'decimal' : undefined}
                            maxLength={2000}
                            value={currentText}
                            onBlur={() => markFieldTouched(field.id)}
                            onChange={(e) => {
                              markFieldTouched(field.id);
                              onFieldValueChange?.(field.id, { valueText: e.target.value });
                            }}
                            className="min-h-11"
                            data-testid={`direct-form-field-${field.id}`}
                          />
                          {hintCode ? (
                            <p
                              className="text-xs text-warning"
                              role="status"
                              data-testid={`direct-form-hint-${field.id}`}
                            >
                              {t(`fieldHints.${hintCode}`)}
                            </p>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              <Button
                type="submit"
                className={cn('min-h-11 w-full', ctaBrand.className)}
                style={ctaBrand.style}
                {...(ctaBrand['data-sign-branded-cta'] ? { 'data-sign-branded-cta': ctaBrand['data-sign-branded-cta'] } : {})}
                loading={starting}
                data-testid="direct-start-btn"
              >
                {starting
                  ? t('startingButton')
                  : isApprover
                    ? t('startButtonApprover')
                    : t('startButtonSigner', { count: String(viewState.fieldCount) })}
              </Button>
            </form>
          </CardContent>
        </Card>

        <div className="space-y-2 lg:col-span-5">
          <Button
            type="button"
            variant="outline"
            className="min-h-11 w-full justify-between lg:hidden"
            aria-expanded={mobilePdfOpen}
            onClick={() => setMobilePdfOpen((prev) => !prev)}
            data-testid="sign-direct-pdf-toggle-btn"
          >
            <span>{mobilePdfOpen ? t('hidePdfPreview') : t('showPdfPreview')}</span>
            <span className="text-xs text-muted-foreground">
              {t('pdfPagesBadge', { count: String(viewState.pageCount) })}
            </span>
          </Button>
          <div
            className={cn('space-y-2', mobilePdfOpen ? 'block' : 'hidden lg:block')}
            data-testid="sign-direct-pdf-preview"
          >
            {pdfError ? (
              <ErrorText>{pdfError}</ErrorText>
            ) : loadingPdf && !pdfBytes ? (
              <Card>
                <CardContent className="py-8 text-center text-sm text-muted-foreground">
                  {t('pdfLoading')}
                </CardContent>
              </Card>
            ) : (
              <PdfCanvasViewer
                pdfBytes={pdfBytes}
                pageNumber={pageNumber}
                pageCount={viewState.pageCount}
                scale={scale}
                onPageChange={onPageChange}
                onScaleChange={onScaleChange}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function SignDirectPage() {
  const t = useTranslations('sign.direct');
  const navigate = useNavigate();

  const [token, setToken] = useState<string | null>(() => extractInitialDirectToken());
  const [tokenEpoch, setTokenEpoch] = useState(0);
  const [otpSessionToken, setOtpSessionToken] = useState<string | null>(null);

  const [viewState, setViewState] = useState<PublicDirectSignViewState | null>(null);
  const [loadingView, setLoadingView] = useState(false);
  // Load failures are flags shown as t('invalidHint') at render, so they follow the language switch (#8406) and loadView
  // needs no translator: a switch must never re-run it (that would refetch without the OTP claim and reset the page).
  const [viewError, setViewError] = useState(false);

  const [pdfBytes, setPdfBytes] = useState<Uint8Array | null>(null);
  const [loadingPdf, setLoadingPdf] = useState(false);
  const [pdfError, setPdfError] = useState(false);
  const [pageNumber, setPageNumber] = useState(1);
  const [scale, setScale] = useState(0.95);

  const [otpEmail, setOtpEmail] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [otpSent, setOtpSent] = useState(false);
  const [maskedEmail, setMaskedEmail] = useState<string | null>(null);
  const [otpSending, setOtpSending] = useState(false);
  const [otpVerifying, setOtpVerifying] = useState(false);
  const [otpLocked, setOtpLocked] = useState(false);
  const [otpError, setOtpError] = useState<string | null>(null);

  const [recipientName, setRecipientName] = useState('');
  const [recipientEmail, setRecipientEmail] = useState('');
  const [mergeValues, setMergeValues] = useState<Record<string, string>>(() => Object.create(null) as Record<string, string>);
  const [intakeValues, setIntakeValues] = useState<Record<string, string>>(() => Object.create(null) as Record<string, string>);
  const [intakeFieldErrorKey, setIntakeFieldErrorKey] = useState<string | null>(null);
  const [fieldValues, setFieldValues] = useState<SignDirectFieldValues>({});
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

  const requestGenRef = useRef(0);
  const linkSessionRef = useRef(0);

  const resetDirectTransientState = useCallback(() => {
    requestGenRef.current += 1;
    linkSessionRef.current += 1;
    setOtpSessionToken(null);
    setViewState(null);
    setLoadingView(false);
    setViewError(false);
    setPdfBytes(null);
    setLoadingPdf(false);
    setPdfError(false);
    setPageNumber(1);
    setOtpEmail('');
    setOtpCode('');
    setOtpSent(false);
    setMaskedEmail(null);
    setOtpSending(false);
    setOtpVerifying(false);
    setOtpLocked(false);
    setOtpError(null);
    setRecipientName('');
    setRecipientEmail('');
    setMergeValues(() => Object.create(null) as Record<string, string>);
    setIntakeValues(() => Object.create(null) as Record<string, string>);
    setIntakeFieldErrorKey(null);
    setFieldValues({});
    otpRequestInFlightRef.current = null;
    otpVerifyInFlightRef.current = null;
    startInFlightRef.current = null;
    setStarting(false);
    setStartError(null);
  }, []);

  useEffect(() => {
    return subscribeToHash(() => {
      const hadHash = typeof window !== 'undefined' && Boolean(window.location.hash);
      const next = readSignTokenFromHash();
      if (hadHash) {
        scrubSignTokenHash();
      }
      if (next) {
        rememberDirectSignToken(next);
        resetDirectTransientState();
        setToken(next);
        setTokenEpoch((n) => n + 1);
      } else if (hadHash) {
        forgetDirectSignToken();
        resetDirectTransientState();
        setToken(null);
      }
    });
  }, [resetDirectTransientState]);

  const loadView = useCallback(
    async (activeToken: string, activeClaim: string | null) => {
      const requestId = ++requestGenRef.current;
      const session = linkSessionRef.current;
      setLoadingView(true);
      setViewError(false);
      setPdfError(false);
      setPdfBytes(null);
      try {
        const view = await publicDirectSignApi.view(activeToken, activeClaim);
        if (requestGenRef.current !== requestId || linkSessionRef.current !== session) return;
        setViewState(view);
        if (view.state === 'ready') {
          if (view.verifiedEmail) {
            setRecipientEmail(view.verifiedEmail);
          }
          setLoadingPdf(true);
          try {
            const bytes = await publicDirectSignApi.pdf(activeToken, activeClaim);
            if (requestGenRef.current !== requestId || linkSessionRef.current !== session) return;
            setPdfBytes(bytes);
          } catch (pdfErr) {
            if (requestGenRef.current !== requestId || linkSessionRef.current !== session) return;
            if (isOtpRequiredError(pdfErr)) {
              setOtpSessionToken(null);
              setOtpSent(false);
              setOtpCode('');
              setViewState({
                state: 'otp_required',
                orgName: view.orgName,
                ...(view.branding !== undefined ? { branding: view.branding } : {}),
                title: view.title,
                description: view.description,
                roleLabel: view.roleLabel,
                signerRole: view.signerRole,
                requireEmailOtp: true,
              });
            } else {
              setPdfError(true);
            }
          } finally {
            if (requestGenRef.current === requestId && linkSessionRef.current === session) {
              setLoadingPdf(false);
            }
          }
        }
      } catch (error) {
        if (requestGenRef.current !== requestId || linkSessionRef.current !== session) return;
        if (error instanceof PublicSignError && error.status === 404) {
          forgetDirectSignToken();
        }
        setViewError(true);
        setViewState(null);
      } finally {
        if (requestGenRef.current === requestId && linkSessionRef.current === session) {
          setLoadingView(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    if (!token) return;
    void loadView(token, null);
  }, [token, tokenEpoch, loadView]);

  const otpRequestInFlightRef = useRef<number | null>(null);
  const otpVerifyInFlightRef = useRef<number | null>(null);
  const startInFlightRef = useRef<number | null>(null);

  const handleRequestOtp = async () => {
    const session = linkSessionRef.current;
    if (!token || otpRequestInFlightRef.current === session) return;
    const activeToken = token;
    const cleanEmail = otpEmail.trim().toLowerCase();
    if (!SIMPLE_EMAIL_PATTERN.test(cleanEmail)) {
      setOtpError(t('emailInvalidError'));
      return;
    }
    otpRequestInFlightRef.current = session;
    setOtpSending(true);
    setOtpError(null);
    setOtpLocked(false);
    try {
      const res = await publicDirectSignApi.requestOtp(activeToken, cleanEmail);
      if (linkSessionRef.current !== session) return;
      setOtpSent(true);
      setMaskedEmail(res.maskedEmail ?? cleanEmail);
      setOtpCode('');
      toast(t('otpSentToast'));
    } catch (error) {
      if (linkSessionRef.current !== session) return;
      if (error instanceof PublicSignError && error.status === 404) {
        forgetDirectSignToken();
        setViewError(true);
        setViewState(null);
        return;
      }
      setOtpError(publicErrorMessage(error, t('otpRequestFailed')));
    } finally {
      if (otpRequestInFlightRef.current === session) {
        otpRequestInFlightRef.current = null;
      }
      if (linkSessionRef.current === session) {
        setOtpSending(false);
      }
    }
  };

  const handleVerifyOtp = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const session = linkSessionRef.current;
    if (!token || otpVerifyInFlightRef.current === session) return;
    const activeToken = token;
    const cleanEmail = otpEmail.trim().toLowerCase();
    otpVerifyInFlightRef.current = session;
    setOtpVerifying(true);
    setOtpError(null);
    try {
      const res = await publicDirectSignApi.verifyOtp(activeToken, cleanEmail, otpCode.trim());
      if (linkSessionRef.current !== session) return;
      if (!res.ok) {
        if (res.locked) {
          setOtpLocked(true);
          setOtpError(t('otpLocked'));
          return;
        }
        if (res.expired) {
          setOtpError(t('otpExpired'));
          return;
        }
        if (res.notReady) {
          setOtpError(t('otpNotReady'));
          return;
        }
        setOtpError(t('otpInvalid', { attempts: String(res.attemptsRemaining) }));
        return;
      }
      const nextClaim = res.otpSessionToken ?? null;
      setOtpSessionToken(nextClaim);
      setRecipientEmail(res.verifiedEmail ?? cleanEmail);
      await loadView(activeToken, nextClaim);
    } catch (error) {
      if (linkSessionRef.current !== session) return;
      if (error instanceof PublicSignError && error.status === 404) {
        forgetDirectSignToken();
        setViewError(true);
        setViewState(null);
        return;
      }
      setOtpError(publicErrorMessage(error, t('otpVerifyFailed')));
    } finally {
      if (otpVerifyInFlightRef.current === session) {
        otpVerifyInFlightRef.current = null;
      }
      if (linkSessionRef.current === session) {
        setOtpVerifying(false);
      }
    }
  };

  const handleStart = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const session = linkSessionRef.current;
    if (!token || viewState?.state !== 'ready' || startInFlightRef.current === session) return;
    const activeToken = token;
    const snapshotView = viewState;
    const effectiveEmail =
      snapshotView.otpVerified && snapshotView.verifiedEmail ? snapshotView.verifiedEmail : recipientEmail;
    const checked = validateDirectStartForm({
      name: recipientName,
      email: effectiveEmail,
      emailRequired: snapshotView.emailRequired,
      mergeVariables: snapshotView.mergeVariables,
      mergeValues,
      formFields: snapshotView.formFields,
      fieldValues,
      intakeSchema: snapshotView.intakeSchema,
      intakeValues,
    });
    if (!checked.ok) {
      setStartError(t(checked.errorKey));
      setIntakeFieldErrorKey(checked.errorFieldKey ?? null);
      return;
    }

    startInFlightRef.current = session;
    setStarting(true);
    setStartError(null);
    setIntakeFieldErrorKey(null);
    try {
      const started = await publicDirectSignApi.start({
        token: activeToken,
        name: checked.name,
        email: checked.email,
        otpSessionToken,
        ...(checked.mergeValues ? { mergeValues: checked.mergeValues } : {}),
        ...(checked.fieldValues && Object.keys(checked.fieldValues).length > 0
          ? { fieldValues: checked.fieldValues }
          : {}),
        ...(checked.intakeValues ? { intakeValues: checked.intakeValues } : {}),
      });
      if (linkSessionRef.current !== session) return;
      rememberDirectHandoffReceiptMeta({
        hasCountersigner: Boolean(snapshotView.hasCountersigner),
        countersignerRoleLabel: snapshotView.countersignerRoleLabel ?? null,
      });
      handoffDirectSigningToken(started.signingToken, (opts) => navigate(opts as never));
    } catch (error) {
      if (linkSessionRef.current !== session) return;
      if (isOtpRequiredError(error)) {
        setOtpSessionToken(null);
        setOtpSent(false);
        setOtpCode('');
        setOtpError(t('otpExpired'));
        setPdfBytes(null);
        setViewState({
          state: 'otp_required',
          orgName: snapshotView.orgName,
          ...(snapshotView.branding !== undefined ? { branding: snapshotView.branding } : {}),
          title: snapshotView.title,
          description: snapshotView.description,
          roleLabel: snapshotView.roleLabel,
          signerRole: snapshotView.signerRole,
          requireEmailOtp: true,
        });
        return;
      }
      if (error instanceof PublicSignError && error.status === 404) {
        forgetDirectSignToken();
        setViewError(true);
        setViewState(null);
        return;
      }
      setStartError(publicErrorMessage(error, t('invalidTitle')));
    } finally {
      if (startInFlightRef.current === session) {
        startInFlightRef.current = null;
      }
      if (linkSessionRef.current === session) {
        setStarting(false);
      }
    }
  };

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <ScreenTitle name={viewState?.title ?? t('invalidTitle')} />

      <SignBrandedHeader
        branding={viewState?.branding}
        orgName={viewState?.orgName}
        rightContent={<SignPublicHeaderActions note={t('securityNote')} />}
      />

      <main className="mx-auto w-full max-w-5xl flex-1 px-3 py-5 pb-20 sm:px-6">
        {!token || viewError ? (
          <Card data-testid="sign-direct-invalid">
            <CardHeader>
              <CardTitle>{t('invalidTitle')}</CardTitle>
              <CardDescription>{t('invalidHint')}</CardDescription>
            </CardHeader>
          </Card>
        ) : loadingView ? (
          <ListSkeleton rows={4} />
        ) : viewState?.state === 'otp_required' ? (
          <SignDirectOtpCard
            viewState={viewState}
            email={otpEmail}
            otpCode={otpCode}
            otpSent={otpSent}
            maskedEmail={maskedEmail}
            otpSending={otpSending}
            otpVerifying={otpVerifying}
            otpLocked={otpLocked}
            otpError={otpError}
            onEmailChange={(value) => {
              setOtpEmail(value);
              setOtpError(null);
              setOtpLocked(false);
            }}
            onOtpCodeChange={(value) => {
              setOtpCode(value);
              setOtpError(null);
            }}
            onRequestOtp={() => void handleRequestOtp()}
            onVerifyOtp={(e) => void handleVerifyOtp(e)}
          />
        ) : viewState?.state === 'ready' ? (
          <SignDirectReadyView
            viewState={viewState}
            name={recipientName}
            email={recipientEmail}
            mergeValues={mergeValues}
            intakeValues={intakeValues}
            intakeFieldErrorKey={intakeFieldErrorKey}
            fieldValues={fieldValues}
            starting={starting}
            startError={startError}
            pdfBytes={pdfBytes}
            loadingPdf={loadingPdf}
            pdfError={pdfError ? t('invalidHint') : null}
            pageNumber={pageNumber}
            scale={scale}
            onNameChange={(value) => {
              setRecipientName(value);
              setStartError(null);
            }}
            onEmailChange={(value) => {
              setRecipientEmail(value);
              setStartError(null);
            }}
            onMergeValueChange={(key, value) => {
              setMergeValues((prev) => {
                const next = Object.assign(Object.create(null), prev) as Record<string, string>;
                Object.defineProperty(next, key, {
                  value,
                  enumerable: true,
                  writable: true,
                  configurable: true,
                });
                return next;
              });
              setStartError(null);
            }}
            onIntakeValueChange={(key, value) => {
              setIntakeValues((prev) => {
                const next = Object.assign(Object.create(null), prev) as Record<string, string>;
                Object.defineProperty(next, key, {
                  value,
                  enumerable: true,
                  writable: true,
                  configurable: true,
                });
                return next;
              });
              setStartError(null);
              setIntakeFieldErrorKey(null);
            }}
            onFieldValueChange={(fieldId, nextVal) => {
              setFieldValues((prev) => ({ ...prev, [fieldId]: nextVal }));
              setStartError(null);
            }}
            onPageChange={setPageNumber}
            onScaleChange={setScale}
            onStart={(e) => void handleStart(e)}
          />
        ) : viewState?.state === 'already_completed' ? (
          <SignDirectCompletedView viewState={viewState} />
        ) : null}
      </main>
      <SignBrandedFooter branding={viewState?.branding} />
    </div>
  );
}
