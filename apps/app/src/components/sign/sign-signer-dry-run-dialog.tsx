// SPDX-License-Identifier: AGPL-3.0-only
// Sender-side interactive signer dry-run simulator dialog (eSign Slice 83, Wave 22 package C, #8587).
// Pure in-memory simulation: zero signing tokens minted, zero DB writes, zero emails/SMS sent.
// Supports switching recipient roles (Signer, Approver, CC), Desktop vs Phone 375 px viewport,
// VI/EN recipient preview language, conditional visibility, live Decimal formulas & pricing tables,
// gate badges (passcode / Email OTP / VietQR deposit), and deterministic + optional Vy flow check
// (strictly refusing confidential hr_contract and meeting_minutes sources).
import { useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  evaluateSignPricingTable,
  zSignPricingTableSelection,
  type SignPricingTableConfig,
  type SignPricingTableSelection,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { cn } from '@ludy/ui/lib/utils';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { signApi } from '../../lib/sign-api.ts';
import type { SignRoutingMode } from '../../lib/sign-fields.ts';
import {
  DRY_RUN_LANGUAGES,
  DRY_RUN_VIEWPORTS,
  buildInitialDryRunSamples,
  formatDryRunVnd,
  getDryRunPreviewCopy,
  isDryRunConfidentialSource,
  normalizeDryRunLanguage,
  runDryRunDeterministicFlowCheck,
  simulateDryRunForRole,
  type DryRunDepositInput,
  type DryRunDocumentInput,
  type DryRunFieldInput,
  type DryRunFlowCheckReport,
  type DryRunFlowFinding,
  type DryRunLanguage,
  type DryRunRoleInput,
  type DryRunSampleValue,
  type DryRunSimulatedField,
  type DryRunViewport,
} from '../../lib/sign-signer-dry-run.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { missingSuggestedTemplateFields, pickSuggestionTargetRole } from './save-as-template-dialog.tsx';

const SAMPLE_TODAY_ISO = '2026-12-13';
const FOCUS_RING_CLASS = 'rounded-sm focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none';

export interface DryRunVyLogicAdvisory {
  readonly fieldKey: string;
  readonly reason: string;
}

export type DryRunVyCheckState =
  | { readonly phase: 'idle' }
  | {
      readonly phase: 'loading';
      readonly deterministic: DryRunFlowCheckReport;
    }
  | {
      readonly phase: 'ready';
      readonly source: 'ai' | 'deterministic' | 'confidential';
      readonly deterministic: DryRunFlowCheckReport;
      readonly vySummary?: string | null | undefined;
      readonly vyMissingTemplateFields?: readonly string[] | undefined;
      readonly vyLogicSuggestions?: readonly DryRunVyLogicAdvisory[] | undefined;
      readonly vyFailedFallback?: boolean | undefined;
    };

function parsePricingSelection(raw: string): SignPricingTableSelection | null {
  if (!raw || !raw.trim().startsWith('{')) return null;
  try {
    const parsed = zSignPricingTableSelection.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

interface DryRunPricingFieldEditorProps {
  readonly fieldId: string;
  readonly label: string;
  readonly config: SignPricingTableConfig;
  readonly valueText: string;
  readonly language: DryRunLanguage;
  readonly depositPercent: number | null;
  readonly onChangeValueText: (nextJson: string) => void;
}

function DryRunPricingFieldEditor({
  fieldId,
  label,
  config,
  valueText,
  language,
  depositPercent,
  onChangeValueText,
}: DryRunPricingFieldEditorProps) {
  const copy = getDryRunPreviewCopy(language);
  const selection = useMemo(() => parsePricingSelection(valueText), [valueText]);

  const computed = useMemo(() => {
    if (!selection) return null;
    const res = evaluateSignPricingTable(config, selection, Decimal);
    return res.ok ? res.result : null;
  }, [config, selection]);

  const estimatedDeposit = useMemo(() => {
    if (!computed || !depositPercent || depositPercent <= 0) return null;
    try {
      const grand = new Decimal(computed.grandTotal);
      if (!grand.isFinite() || grand.lte(0)) return null;
      const vnd = grand.times(depositPercent).div(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
      return formatDryRunVnd(vnd, language);
    } catch {
      return null;
    }
  }, [computed, depositPercent, language]);

  const selectPackage = (packageId: string) => {
    const currentAddons: Record<string, number> = { ...selection?.addons };
    if (!selection) {
      for (const addon of config.addons) {
        if ((addon.defaultQty ?? 0) > 0) {
          currentAddons[addon.id] = addon.defaultQty!;
        }
      }
    }
    onChangeValueText(JSON.stringify({ packageId, addons: currentAddons }));
  };

  const setAddonQty = (addonId: string, nextQty: number) => {
    const activePkgId =
      selection?.packageId ??
      config.packages.find((p) => p.defaultSelected)?.id ??
      config.packages[0]?.id;
    if (!activePkgId) return;
    const nextAddons: Record<string, number> = { ...selection?.addons };
    if (nextQty <= 0) delete nextAddons[addonId];
    else nextAddons[addonId] = nextQty;
    onChangeValueText(JSON.stringify({ packageId: activePkgId, addons: nextAddons }));
  };

  return (
    <fieldset className="w-full min-w-0 space-y-2.5" data-testid={`sign-dry-run-pricing-${fieldId}`}>
      <legend className="text-xs font-medium text-foreground">{label}</legend>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {config.packages.map((pkg) => {
          const isSelected = selection?.packageId === pkg.id;
          return (
            <button
              key={pkg.id}
              type="button"
              aria-pressed={isSelected}
              onClick={() => selectPackage(pkg.id)}
              data-testid={`sign-dry-run-pricing-pkg-${pkg.id}`}
              className={cn(
                'flex min-h-11 w-full min-w-0 flex-col items-start justify-between gap-1 rounded-md border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                isSelected
                  ? 'border-primary bg-primary/5 text-foreground'
                  : 'border-border bg-card text-foreground hover:bg-muted/40',
              )}
            >
              <div className="flex w-full min-w-0 items-center justify-between gap-2">
                <span className="min-w-0 truncate text-sm font-semibold">{pkg.name}</span>
                {isSelected ? (
                  <Badge variant="default" className="shrink-0 text-xs">
                    {copy.pricingSelectedBadge}
                  </Badge>
                ) : null}
              </div>
              {pkg.description ? (
                <p className="w-full break-words text-xs text-muted-foreground">{pkg.description}</p>
              ) : null}
              <span className="font-sans text-sm font-semibold tabular-nums text-foreground">
                {formatDryRunVnd(pkg.unitPrice, language)}
              </span>
            </button>
          );
        })}
      </div>

      {config.addons.length > 0 ? (
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-muted-foreground">{copy.pricingAddonsLabel}</p>
          {config.addons.map((addon) => {
            const qty = selection?.addons[addon.id] ?? 0;
            const minQty = addon.minQty ?? 0;
            const maxQty = addon.allowQuantity ? (addon.maxQty ?? 10) : 1;
            return (
              <div
                key={addon.id}
                className={cn(
                  'flex min-h-11 w-full min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm',
                  qty > 0 ? 'border-primary/60 bg-primary/5' : 'border-border bg-card',
                )}
                data-testid={`sign-dry-run-pricing-addon-${addon.id}`}
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-medium text-foreground">{addon.name}</p>
                  <p className="font-sans text-xs tabular-nums text-muted-foreground">
                    + {formatDryRunVnd(addon.unitPrice, language)}
                  </p>
                </div>
                {addon.allowQuantity ? (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-disabled={qty <= minQty || undefined}
                      className={cn('min-h-11 min-w-11 p-0', qty <= minQty && 'opacity-50')}
                      onClick={() => {
                        if (qty > minQty) setAddonQty(addon.id, qty - 1);
                      }}
                      aria-label={copy.pricingDecreaseQtyAria(addon.name)}
                      data-testid={`sign-dry-run-pricing-dec-${addon.id}`}
                    >
                      -
                    </Button>
                    <span
                      className="w-7 text-center font-mono text-sm font-medium tabular-nums"
                      data-testid={`sign-dry-run-pricing-qty-${addon.id}`}
                    >
                      {qty}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-disabled={qty >= maxQty || undefined}
                      className={cn('min-h-11 min-w-11 p-0', qty >= maxQty && 'opacity-50')}
                      onClick={() => {
                        if (qty < maxQty) setAddonQty(addon.id, qty + 1);
                      }}
                      aria-label={copy.pricingIncreaseQtyAria(addon.name)}
                      data-testid={`sign-dry-run-pricing-inc-${addon.id}`}
                    >
                      +
                    </Button>
                  </div>
                ) : (
                  <Button
                    type="button"
                    variant={qty > 0 ? 'default' : 'outline'}
                    size="sm"
                    className="min-h-11 shrink-0 px-3 text-xs"
                    aria-pressed={qty > 0}
                    onClick={() => setAddonQty(addon.id, qty > 0 ? 0 : 1)}
                    data-testid={`sign-dry-run-pricing-toggle-${addon.id}`}
                  >
                    {qty > 0 ? copy.pricingAddonAdded : copy.pricingAddonAdd}
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      ) : null}

      {computed ? (
        <div
          className="space-y-1 rounded-md border border-border bg-muted/30 p-3 text-xs"
          data-testid={`sign-dry-run-pricing-summary-${fieldId}`}
        >
          <div className="flex items-center justify-between gap-2 text-muted-foreground">
            <span>{copy.pricingSubtotal}</span>
            <span className="font-sans tabular-nums" data-testid={`sign-dry-run-pricing-subtotal-${fieldId}`}>
              {formatDryRunVnd(computed.subtotal, language)}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2 text-muted-foreground">
            <span>{copy.pricingVat(computed.vatRate)}</span>
            <span className="font-sans tabular-nums" data-testid={`sign-dry-run-pricing-vat-${fieldId}`}>
              {formatDryRunVnd(computed.vatAmount, language)}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2 border-t border-border pt-1.5 text-sm font-semibold text-foreground">
            <span>{copy.pricingGrandTotal}</span>
            <span className="font-sans tabular-nums" data-testid={`sign-dry-run-pricing-total-${fieldId}`}>
              {formatDryRunVnd(computed.grandTotal, language)}
            </span>
          </div>
          {estimatedDeposit && depositPercent ? (
            <div className="flex items-center justify-between gap-2 pt-1 text-xs font-medium text-primary">
              <span>{copy.pricingEstimatedDeposit(depositPercent)}</span>
              <span className="font-sans tabular-nums" data-testid={`sign-dry-run-pricing-deposit-${fieldId}`}>
                {estimatedDeposit}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
    </fieldset>
  );
}

export interface SignSignerDryRunViewProps {
  readonly roles: readonly DryRunRoleInput[];
  readonly activeRoleId: string | null;
  readonly onSelectRole: (roleId: string) => void;
  readonly viewport: DryRunViewport;
  readonly onSelectViewport: (viewport: DryRunViewport) => void;
  readonly previewLanguage: DryRunLanguage;
  readonly onSelectLanguage: (language: DryRunLanguage) => void;
  readonly fields: readonly DryRunFieldInput[];
  readonly documents: readonly DryRunDocumentInput[];
  readonly fallbackTitle: string;
  readonly routingMode: SignRoutingMode;
  readonly sourceKind?: string | null | undefined;
  readonly deposit?: DryRunDepositInput | null | undefined;
  readonly samples: Readonly<Record<string, DryRunSampleValue>>;
  readonly onUpdateSample: (fieldId: string, patch: DryRunSampleValue) => void;
  readonly onResetSamples: () => void;
  readonly announcement: string;
  readonly vyState: DryRunVyCheckState;
  readonly aiOffOrBudgetStop: boolean;
  readonly hasUnsavedChanges?: boolean | undefined;
  readonly onRunVyCheck: () => void;
  readonly roleHeadingRef?: RefObject<HTMLHeadingElement | null> | undefined;
}

export function SignSignerDryRunView(props: SignSignerDryRunViewProps) {
  const t = useTranslations('sign.signerDryRun');
  const idPrefix = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const internalHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const hadFocusInsideRef = useRef(false);
  const prevControlIdsRef = useRef<ReadonlySet<string> | null>(null);
  const headingRef = props.roleHeadingRef ?? internalHeadingRef;

  const sim = useMemo(
    () =>
      simulateDryRunForRole({
        roles: props.roles,
        activeRoleId: props.activeRoleId,
        fields: props.fields,
        documents: props.documents,
        fallbackTitle: props.fallbackTitle,
        routingMode: props.routingMode,
        sourceKind: props.sourceKind,
        deposit: props.deposit,
        samples: props.samples,
        previewLanguage: props.previewLanguage,
      }),
    [
      props.roles,
      props.activeRoleId,
      props.fields,
      props.documents,
      props.fallbackTitle,
      props.routingMode,
      props.sourceKind,
      props.deposit,
      props.samples,
      props.previewLanguage,
    ],
  );

  // Guard against keyboard focus dropping to document.body if a conditional field or dynamic role unmounts.
  useEffect(() => {
    const currentIds = new Set<string>();
    for (const r of props.roles) currentIds.add(`role:${r.id}`);
    for (const f of sim.visibleFields) currentIds.add(`field:${f.id}`);
    const prevIds = prevControlIdsRef.current;
    prevControlIdsRef.current = currentIds;

    if (typeof document === 'undefined') return;
    const active = document.activeElement;
    if (active && rootRef.current?.contains(active)) {
      hadFocusInsideRef.current = true;
      return;
    }
    const controlRemoved =
      prevIds !== null && [...prevIds].some((id) => !currentIds.has(id));
    if (!active || active === document.body || !active.isConnected) {
      if (hadFocusInsideRef.current || controlRemoved) {
        hadFocusInsideRef.current = true;
        headingRef.current?.focus();
      }
      return;
    }
    hadFocusInsideRef.current = false;
  });

  const prefilledFieldIds = useMemo(() => {
    const ids = new Set<string>();
    for (const f of props.fields) {
      if (f.fieldType === 'text' && f.valueText && f.valueText.trim().length > 0) {
        ids.add(f.id);
      }
    }
    return ids;
  }, [props.fields]);

  const copy = getDryRunPreviewCopy(props.previewLanguage);
  const isConfidential = isDryRunConfidentialSource(props.sourceKind);
  const vyBusy = props.vyState.phase === 'loading';
  const vyReport = props.vyState.phase === 'idle' ? null : props.vyState.deterministic;

  const roleDisplayLabel = (role: DryRunRoleInput): string => {
    const primary = role.name?.trim() || role.roleLabel?.trim() || role.roleKey?.trim() || role.id;
    const sub =
      role.name?.trim() && role.roleLabel?.trim() && role.name.trim() !== role.roleLabel.trim()
        ? `${role.name.trim()} (${role.roleLabel.trim()})`
        : primary;
    return sub;
  };

  const roleKindBadgeLabel = (signerRole: DryRunRoleInput['signerRole']): string => {
    if (signerRole === 'approver') return copy.roleBadgeApprover;
    if (signerRole === 'cc') return copy.roleBadgeCc;
    return copy.roleBadgeSigner;
  };

  const renderFindingText = (finding: DryRunFlowFinding): string => {
    switch (finding.code) {
      case 'SIGNER_ZERO_FIELDS':
        return t('vyFindingSignerZeroFields', { role: finding.roleName ?? '' });
      case 'SIGNER_MISSING_SIGNATURE':
        return t('vyFindingSignerMissingSignature', { role: finding.roleName ?? '' });
      case 'UNREACHABLE_CONDITION':
        return finding.referencedKey
          ? t('vyFindingUnreachableConditionRef', {
              field: finding.fieldLabel ?? '',
              ref: finding.referencedKey,
            })
          : t('vyFindingUnreachableCondition', { field: finding.fieldLabel ?? '' });
      case 'FORMULA_MISSING_OR_INVALID_REF':
        return finding.referencedKey
          ? t('vyFindingFormulaBadRefKey', {
              field: finding.fieldLabel ?? '',
              ref: finding.referencedKey,
            })
          : t('vyFindingFormulaBadRef', { field: finding.fieldLabel ?? '' });
      case 'FORMULA_HIDDEN_FIELD':
        return t('vyFindingFormulaHiddenField', {
          field: finding.fieldLabel ?? '',
          ref: finding.referencedKey ?? '',
        });
      case 'MISSING_REQUIRED_LABEL':
        return t('vyFindingMissingRequiredLabel', { field: finding.fieldLabel ?? '' });
      case 'MISSING_CHOICE_OPTIONS':
        return t('vyFindingMissingChoiceOptions', { field: finding.fieldLabel ?? '' });
      case 'DEPOSIT_FORMULA_MISSING_REF':
        return t('vyFindingDepositFormulaMissingRef', { ref: finding.referencedKey ?? '' });
      case 'SIGN_DEPOSIT_CURRENCY_MISMATCH':
        return t('vyFindingDepositCurrencyMismatch', {
          ref: finding.referencedKey ?? finding.fieldLabel ?? '',
        });
    }
  };

  const renderSampleField = (field: DryRunSimulatedField) => {
    const controlId = `${idPrefix}-field-${field.id}`;
    const targetDepKey = props.deposit?.formulaFieldKey?.trim() || null;
    const depositPctForPricing =
      props.deposit &&
      props.deposit.amountMode === 'formula' &&
      field.fieldKey &&
      targetDepKey === field.fieldKey &&
      props.fields.filter((f) => (f.fieldKey ?? '').trim() === field.fieldKey).length === 1
        ? props.deposit.depositPercent
        : null;

    return (
      <div
        key={field.id}
        className={cn(
          'space-y-2 rounded-lg border p-3',
          field.isMissingRequired ? 'border-destructive/50 bg-destructive/5' : 'border-border bg-card',
        )}
        data-testid={`sign-dry-run-field-${field.id}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <span className="text-xs text-muted-foreground">
            {copy.pageLabel(props.documents.length > 1 ? field.docTitle : null, field.pageNumber)}
          </span>
          <div className="flex flex-wrap items-center gap-1">
            <Badge variant="outline" className="text-xs">
              {copy.fieldTypeLabels[field.fieldType]}
            </Badge>
            <Badge variant={field.required ? 'secondary' : 'outline'} className="text-xs">
              {field.required ? copy.requiredBadge : copy.optionalBadge}
            </Badge>
            {field.isMissingRequired ? (
              <Badge variant="destructive" className="text-xs" data-testid={`sign-dry-run-missing-${field.id}`}>
                {copy.missingBadge}
              </Badge>
            ) : null}
            {field.fieldType === 'formula' ? (
              <Badge variant="outline" className="text-xs">
                {copy.formulaBadge}
              </Badge>
            ) : null}
            {prefilledFieldIds.has(field.id) ? (
              <Badge variant="secondary" className="text-xs" data-testid={`sign-dry-run-prefilled-${field.id}`}>
                {copy.prefilledBadge}
              </Badge>
            ) : null}
          </div>
        </div>

        {field.fieldType === 'checkbox' ? (
          <div className="flex min-h-11 items-center gap-2.5">
            <Checkbox
              id={controlId}
              checked={field.valueChecked}
              onCheckedChange={(checked) =>
                props.onUpdateSample(field.id, { valueChecked: checked === true })
              }
              data-testid={`sign-dry-run-input-${field.id}`}
            />
            <Label htmlFor={controlId} className="cursor-pointer text-sm text-foreground">
              {field.label}
            </Label>
          </div>
        ) : field.fieldType === 'pricing_table' && field.pricingConfig ? (
          <DryRunPricingFieldEditor
            fieldId={field.id}
            label={field.label}
            config={field.pricingConfig}
            valueText={field.valueText}
            language={props.previewLanguage}
            depositPercent={depositPctForPricing}
            onChangeValueText={(nextJson) => props.onUpdateSample(field.id, { valueText: nextJson })}
          />
        ) : field.fieldType === 'radio' ? (
          <fieldset className="space-y-1.5">
            <legend className="text-xs font-medium text-foreground">{field.label}</legend>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {field.choiceOptions.map((opt, idx) => {
                const optId = `${controlId}-opt-${String(idx)}`;
                const checked = field.valueText === opt;
                return (
                  <Label
                    key={opt}
                    htmlFor={optId}
                    className={cn(
                      'flex min-h-11 cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-xs text-foreground',
                      checked ? 'border-primary bg-primary/5' : 'border-border bg-background',
                    )}
                  >
                    <input
                      id={optId}
                      type="radio"
                      name={controlId}
                      value={opt}
                      checked={checked}
                      onChange={() => props.onUpdateSample(field.id, { valueText: opt })}
                      data-testid={`sign-dry-run-radio-${field.id}-${String(idx)}`}
                    />
                    <span className="min-w-0 break-words">{opt}</span>
                  </Label>
                );
              })}
            </div>
          </fieldset>
        ) : (
          <div className="space-y-1.5">
            <Label htmlFor={controlId} className="text-xs font-medium text-foreground">
              {field.label}
              {field.fieldKey ? (
                <span className="ml-1.5 font-mono text-xs font-normal text-muted-foreground">
                  ({field.fieldKey})
                </span>
              ) : null}
            </Label>

            {field.fieldType === 'signature' || field.fieldType === 'stamp' ? (
              <Button
                id={controlId}
                type="button"
                variant={field.signed ? 'secondary' : 'outline'}
                aria-pressed={field.signed}
                className="min-h-11 w-full justify-start text-xs"
                onClick={() => props.onUpdateSample(field.id, { signed: !field.signed })}
                data-testid={`sign-dry-run-input-${field.id}`}
              >
                {field.fieldType === 'stamp'
                  ? field.signed
                    ? copy.stampSampleToggleOn
                    : copy.stampSampleToggleOff
                  : field.signed
                    ? copy.signSampleToggleOn
                    : copy.signSampleToggleOff}
              </Button>
            ) : field.fieldType === 'attachment' ? (
              <Button
                id={controlId}
                type="button"
                variant={field.filled ? 'secondary' : 'outline'}
                aria-pressed={field.filled}
                className="min-h-11 w-full justify-start text-xs"
                onClick={() =>
                  props.onUpdateSample(field.id, {
                    attachmentName: field.filled
                      ? ''
                      : props.previewLanguage === 'en'
                        ? 'sample-attachment.pdf'
                        : 'minh-chung-mau.pdf',
                  })
                }
                data-testid={`sign-dry-run-input-${field.id}`}
              >
                {field.filled
                  ? copy.attachmentToggleOn(field.attachmentName)
                  : copy.attachmentToggleOff}
              </Button>
            ) : field.fieldType === 'pricing_table' ? (
              <Input
                id={controlId}
                readOnly
                value=""
                className="min-h-11 bg-muted/40 text-xs"
                data-testid={`sign-dry-run-input-${field.id}`}
              />
            ) : field.fieldType === 'dropdown' ? (
              <NativeSelect
                id={controlId}
                value={field.valueText}
                onChange={(e) => props.onUpdateSample(field.id, { valueText: e.target.value })}
                className="min-h-11 w-full text-xs [&_select]:min-h-11"
                data-testid={`sign-dry-run-input-${field.id}`}
              >
                <NativeSelectOption value="">{copy.dropdownPlaceholder}</NativeSelectOption>
                {field.choiceOptions.map((opt) => (
                  <NativeSelectOption key={opt} value={opt}>
                    {opt}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            ) : field.fieldType === 'formula' ? (
              <div className="space-y-1">
                <Input
                  id={controlId}
                  readOnly
                  value={
                    field.formulaError
                      ? copy.formulaErrorLabel(field.formulaError)
                      : (field.computedFormulaFormatted ?? '')
                  }
                  className={cn(
                    'min-h-11 bg-muted/40 font-mono text-sm tabular-nums',
                    field.formulaError ? 'border-destructive text-destructive' : 'text-foreground',
                  )}
                  data-testid={`sign-dry-run-formula-output-${field.id}`}
                />
              </div>
            ) : field.fieldType === 'date' ? (
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  id={controlId}
                  type="date"
                  value={field.valueText}
                  onChange={(e) => props.onUpdateSample(field.id, { valueText: e.target.value })}
                  className="min-h-11 flex-1 text-xs"
                  data-testid={`sign-dry-run-input-${field.id}`}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 text-xs"
                  onClick={() => props.onUpdateSample(field.id, { valueText: SAMPLE_TODAY_ISO })}
                  data-testid={`sign-dry-run-date-today-${field.id}`}
                >
                  {copy.dateSampleFillToday}
                </Button>
              </div>
            ) : field.fieldType === 'number' ? (
              <Input
                id={controlId}
                inputMode="decimal"
                value={field.valueText}
                onChange={(e) => props.onUpdateSample(field.id, { valueText: e.target.value })}
                className="min-h-11 font-mono text-sm tabular-nums"
                data-testid={`sign-dry-run-input-${field.id}`}
              />
            ) : (
              <Input
                id={controlId}
                value={field.valueText}
                placeholder={field.fieldType === 'initials' ? copy.initialsPlaceholder : undefined}
                onChange={(e) => props.onUpdateSample(field.id, { valueText: e.target.value })}
                className="min-h-11 text-sm"
                data-testid={`sign-dry-run-input-${field.id}`}
              />
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      ref={rootRef}
      onFocusCapture={() => {
        hadFocusInsideRef.current = true;
      }}
      onClickCapture={() => {
        hadFocusInsideRef.current = true;
      }}
      className="space-y-4"
      data-testid="sign-signer-dry-run-body"
    >
      {/* Polite live region mounts empty so opening the dialog announces no static banner text. */}
      <p
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-testid="sign-dry-run-live"
      >
        {props.announcement}
      </p>

      {/* Toolbar: recipient role, viewport (Desktop vs Phone 375 px), preview language (VI / EN), reset */}
      <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
        {props.roles.length > 0 ? (
          <div className="space-y-1.5">
            <span id={`${idPrefix}-role-group`} className="block text-xs font-medium text-muted-foreground">
              {t('roleGroupLabel')}
            </span>
            <div
              role="group"
              aria-labelledby={`${idPrefix}-role-group`}
              className="flex flex-wrap gap-2"
              data-testid="sign-dry-run-role-group"
            >
              {props.roles.map((role) => {
                const selected = sim.activeRole?.id === role.id;
                return (
                  <Button
                    key={role.id}
                    type="button"
                    variant={selected ? 'default' : 'outline'}
                    className="min-h-11 gap-1.5 text-xs"
                    aria-pressed={selected}
                    onClick={() => props.onSelectRole(role.id)}
                    data-testid={`sign-dry-run-role-${role.id}`}
                  >
                    <span className="truncate">{roleDisplayLabel(role)}</span>
                    <Badge variant={selected ? 'secondary' : 'outline'} className="text-xs">
                      {roleKindBadgeLabel(role.signerRole)}
                    </Badge>
                  </Button>
                );
              })}
            </div>
          </div>
        ) : null}

        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="space-y-1.5">
            <span id={`${idPrefix}-viewport-group`} className="block text-xs font-medium text-muted-foreground">
              {t('viewportGroupLabel')}
            </span>
            <div
              role="group"
              aria-labelledby={`${idPrefix}-viewport-group`}
              className="flex flex-wrap gap-1.5"
              data-testid="sign-dry-run-viewport-group"
            >
              {DRY_RUN_VIEWPORTS.map((vp) => {
                const selected = props.viewport === vp;
                return (
                  <Button
                    key={vp}
                    type="button"
                    variant={selected ? 'default' : 'outline'}
                    size="sm"
                    className="min-h-11 text-xs"
                    aria-pressed={selected}
                    onClick={() => props.onSelectViewport(vp)}
                    data-testid={`sign-dry-run-viewport-${vp}`}
                  >
                    {vp === 'phone' ? t('viewportPhone') : t('viewportDesktop')}
                  </Button>
                );
              })}
            </div>
          </div>

          <div className="space-y-1.5">
            <span id={`${idPrefix}-lang-group`} className="block text-xs font-medium text-muted-foreground">
              {t('languageGroupLabel')}
            </span>
            <div
              role="group"
              aria-labelledby={`${idPrefix}-lang-group`}
              className="flex flex-wrap gap-1.5"
              data-testid="sign-dry-run-lang-group"
            >
              {DRY_RUN_LANGUAGES.map((lang) => {
                const selected = props.previewLanguage === lang;
                return (
                  <Button
                    key={lang}
                    type="button"
                    variant={selected ? 'default' : 'outline'}
                    size="sm"
                    className="min-h-11 text-xs"
                    aria-pressed={selected}
                    onClick={() => props.onSelectLanguage(lang)}
                    data-testid={`sign-dry-run-lang-${lang}`}
                  >
                    {lang === 'en' ? t('langEn') : t('langVi')}
                  </Button>
                );
              })}
            </div>
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 text-xs"
            onClick={props.onResetSamples}
            data-testid="sign-dry-run-reset-btn"
          >
            {t('resetSamplesButton')}
          </Button>
        </div>
      </div>

      {/* Simulated ceremony stage (Desktop full width vs Phone 375 px frame) */}
      <div
        lang={props.previewLanguage}
        data-viewport={props.viewport}
        data-testid="sign-dry-run-stage"
        className={cn(
          'mx-auto space-y-3 bg-background',
          props.viewport === 'phone'
            ? 'w-full max-w-[375px] rounded-2xl border-2 border-border p-3 shadow-xs'
            : 'w-full rounded-xl border border-border p-4',
        )}
      >
        {props.viewport === 'phone' ? (
          <div className="flex items-center justify-center" data-testid="sign-dry-run-phone-tag">
            <Badge variant="outline" className="text-xs">
              {t('viewportPhoneFrameTag')}
            </Badge>
          </div>
        ) : null}

        <div
          role="note"
          className="rounded-lg border border-dashed border-warning bg-warning/10 p-3 text-xs text-foreground"
          data-testid="sign-dry-run-banner"
        >
          <p className="font-semibold">{copy.simulationBannerTitle}</p>
          <p className="mt-1 text-muted-foreground">{copy.simulationBannerBody}</p>
        </div>

        {sim.activeRole ? (
          <Card className="border-border/80 bg-muted/20">
            <CardContent className="space-y-2 p-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3
                  ref={headingRef}
                  tabIndex={-1}
                  className={cn('text-sm font-semibold text-foreground', FOCUS_RING_CLASS)}
                  data-testid="sign-dry-run-role-heading"
                >
                  {copy.recipientHeading}: {roleDisplayLabel(sim.activeRole)}
                </h3>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="secondary" className="text-xs">
                    {roleKindBadgeLabel(sim.activeRole.signerRole)}
                  </Badge>
                  <Badge variant="outline" className="text-xs">
                    {props.routingMode === 'sequential'
                      ? copy.routingSequentialStep(sim.activeRole.routingOrder)
                      : copy.routingParallelLabel}
                  </Badge>
                </div>
              </div>

              {sim.gates.length > 0 ? (
                <div className="flex flex-wrap gap-1.5" data-testid="sign-dry-run-gates">
                  {sim.gates.map((gate) => (
                    <Badge key={gate.kind} variant="warning" className="text-xs" data-testid={`sign-dry-run-gate-${gate.kind}`}>
                      {gate.kind === 'passcode'
                        ? copy.gatePasscode(gate.detail)
                        : gate.kind === 'email_otp'
                          ? copy.gateEmailOtp
                          : gate.kind === 'zalo_phone'
                            ? copy.gateZaloPhone(gate.detail ?? '')
                            : copy.gateVietQrDeposit(gate.detail, sim.depositPreview?.depositPercent ?? null)}
                    </Badge>
                  ))}
                </div>
              ) : null}

              {sim.ceremonyMode !== 'cc' ? (
                <div className="flex flex-wrap items-center gap-1.5" data-testid="sign-dry-run-readiness">
                  <Badge variant={sim.readyToComplete ? 'default' : 'destructive'} className="text-xs tabular-nums">
                    {sim.hasFormulaOrPricingError
                      ? copy.readinessErrors
                      : sim.readyToComplete
                        ? copy.readinessReady
                        : copy.readinessMissing(
                            sim.missingRequiredCount,
                            sim.filledRequiredCount,
                            sim.requiredVisibleCount,
                          )}
                  </Badge>
                  {sim.requiredAttachmentCount > 0 ? (
                    <Badge variant="outline" className="text-xs tabular-nums" data-testid="sign-dry-run-attachments-badge">
                      {copy.attachmentsProgress(sim.filledAttachmentCount, sim.requiredAttachmentCount)}
                    </Badge>
                  ) : null}
                </div>
              ) : null}
            </CardContent>
          </Card>
        ) : (
          <h3
            ref={headingRef}
            tabIndex={-1}
            className={cn('text-sm font-medium text-muted-foreground', FOCUS_RING_CLASS)}
            data-testid="sign-dry-run-role-heading"
          >
            {copy.noFieldsForRole}
          </h3>
        )}

        {sim.ceremonyMode === 'cc' ? (
          <Alert data-testid="sign-dry-run-cc-card">
            <AlertTitle>{copy.ccReadOnlyTitle}</AlertTitle>
            <AlertDescription>{copy.ccReadOnlyBody}</AlertDescription>
          </Alert>
        ) : (
          <>
            {sim.isApproverWithoutSignature ? (
              <Alert data-testid="sign-dry-run-approver-card">
                <AlertTitle>{copy.approverNoticeTitle}</AlertTitle>
                <AlertDescription>{copy.approverNoticeBody}</AlertDescription>
              </Alert>
            ) : null}

            {sim.visibleFields.length > 0 ? (
              <div className="space-y-2.5" data-testid="sign-dry-run-visible-fields">
                {sim.visibleFields.map(renderSampleField)}
              </div>
            ) : !sim.isApproverWithoutSignature ? (
              <p className="rounded-md border border-dashed border-border p-3 text-xs text-muted-foreground" data-testid="sign-dry-run-no-fields">
                {copy.noFieldsForRole}
              </p>
            ) : null}

            {sim.hiddenFields.length > 0 ? (
              <p
                className="rounded-md border border-dashed border-border bg-muted/20 p-2.5 text-xs text-muted-foreground"
                data-testid="sign-dry-run-hidden-count"
              >
                {copy.hiddenFieldsSummary(sim.hiddenFields.length)}
              </p>
            ) : null}

            {sim.depositPreview ? (
              <div
                className={cn(
                  'space-y-1 rounded-lg border p-3 text-xs',
                  sim.depositPreview.warningCode
                    ? 'border-warning bg-warning/10'
                    : 'border-border bg-muted/20',
                )}
                data-testid="sign-dry-run-deposit-card"
              >
                <p className="font-semibold text-foreground">{copy.depositCardTitle}</p>
                {sim.depositPreview.warningCode ? (
                  <p
                    className="font-medium text-foreground"
                    data-testid="sign-dry-run-deposit-warning"
                  >
                    {sim.depositPreview.warningCode === 'SIGN_DEPOSIT_CURRENCY_MISMATCH'
                      ? copy.depositCurrencyMismatchWarning(sim.depositPreview.formulaFieldKey ?? '')
                      : copy.depositDuplicateKeyWarning(sim.depositPreview.formulaFieldKey ?? '')}
                  </p>
                ) : (
                  <p className="tabular-nums text-muted-foreground">
                    {sim.depositPreview.pendingFormulaInput || !sim.depositPreview.formattedAmount
                      ? copy.depositPendingFormula(
                          sim.depositPreview.formulaFieldKey ?? '',
                          sim.depositPreview.depositPercent ?? 0,
                        )
                      : copy.depositComputedSummary(
                          sim.depositPreview.formattedAmount,
                          sim.depositPreview.memoToken,
                          sim.depositPreview.dueDays,
                        )}
                  </p>
                )}
              </div>
            ) : null}

            {sim.activeRole ? (
              <div className="space-y-1 pt-1">
                <Button
                  type="button"
                  variant={sim.readyToComplete ? 'default' : 'outline'}
                  aria-disabled="true"
                  onClick={(e) => e.preventDefault()}
                  data-ready={sim.readyToComplete ? 'true' : 'false'}
                  data-testid="sign-dry-run-simulated-cta"
                  className={cn(
                    'min-h-11 w-full cursor-default text-xs',
                    !sim.readyToComplete && 'opacity-60',
                  )}
                >
                  {sim.ceremonyMode === 'approver' ? copy.primaryActionApprover : copy.primaryActionSigner}
                </Button>
                {!sim.readyToComplete ? (
                  <p className="text-center text-xs text-muted-foreground">{copy.primaryActionDisabledHint}</p>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>

      {/* Deterministic + optional Vy flow check */}
      <section
        aria-labelledby={`${idPrefix}-vy-title`}
        className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3"
        data-testid="sign-dry-run-vy-section"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <h3 id={`${idPrefix}-vy-title`} className="text-sm font-semibold text-foreground">
              {t('vySectionTitle')}
            </h3>
            <p className="text-xs text-muted-foreground">{t('vySectionHint')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <AiActionButton
              type="button"
              variant="secondary"
              size="sm"
              aiModule="sign"
              blockedReason={null}
              aria-disabled={vyBusy || undefined}
              aria-busy={vyBusy || undefined}
              onClick={() => {
                if (!vyBusy) props.onRunVyCheck();
              }}
              className={cn('min-h-11 text-xs', vyBusy && 'cursor-wait opacity-70')}
              data-testid="sign-dry-run-vy-btn"
            >
              {vyBusy
                ? t('vyCheckingButton')
                : props.vyState.phase === 'ready'
                  ? t('vyCheckAgainButton')
                  : t('vyCheckButton')}
            </AiActionButton>
            {props.vyState.phase === 'ready' ? (
              <Badge
                variant={props.vyState.source === 'ai' ? 'proposal' : 'outline'}
                className="text-xs"
                data-testid="sign-dry-run-vy-source"
              >
                {props.vyState.source === 'ai'
                  ? t('vySourceAi')
                  : props.vyState.source === 'confidential'
                    ? t('vySourceConfidential')
                    : t('vySourceDeterministic')}
              </Badge>
            ) : null}
          </div>
        </div>

        {props.hasUnsavedChanges ? (
          <p
            className="rounded-md border border-dashed border-border bg-background/70 px-2.5 py-2 text-xs text-muted-foreground"
            data-testid="sign-dry-run-vy-unsaved-hint"
          >
            {t('vyUnsavedChangesHint')}
          </p>
        ) : null}

        {isConfidential ? (
          <p className="text-xs text-muted-foreground" data-testid="sign-dry-run-vy-confidential">
            {t('vyConfidentialRefusal')}
          </p>
        ) : props.aiOffOrBudgetStop ? (
          <p className="text-xs text-muted-foreground" data-testid="sign-dry-run-vy-ai-off">
            {t('vyAiOffHint')}
          </p>
        ) : null}

        {vyReport ? (
          <div className="space-y-2 pt-1" data-testid="sign-dry-run-vy-results">
            {vyReport.findings.length === 0 ? (
              <p className="text-xs font-medium text-foreground" data-testid="sign-dry-run-vy-clean">
                {t('vyNoIssues')}
              </p>
            ) : (
              <div className="space-y-1.5">
                <p className="text-xs font-medium text-foreground">
                  {t('vyIssuesSummary', { count: vyReport.findings.length })}
                </p>
                <ul className="space-y-1" data-testid="sign-dry-run-vy-findings">
                  {vyReport.findings.map((finding) => (
                    <li
                      key={finding.id}
                      className="flex flex-wrap items-start gap-2 rounded-md border border-border bg-background p-2 text-xs"
                      data-testid={`sign-dry-run-finding-${finding.code}`}
                    >
                      <Badge
                        variant={finding.severity === 'critical' ? 'destructive' : 'warning'}
                        className="shrink-0 text-xs"
                      >
                        {finding.severity === 'critical' ? t('vySeverityCritical') : t('vySeverityWarn')}
                      </Badge>
                      <span className="min-w-0 flex-1 text-foreground">{renderFindingText(finding)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {props.vyState.phase === 'ready' && props.vyState.vyFailedFallback ? (
              <p className="text-xs text-muted-foreground">{t('vyErrorFallback')}</p>
            ) : null}

            {props.vyState.phase === 'ready' &&
            (props.vyState.vySummary ||
              (props.vyState.vyMissingTemplateFields && props.vyState.vyMissingTemplateFields.length > 0) ||
              (props.vyState.vyLogicSuggestions && props.vyState.vyLogicSuggestions.length > 0)) ? (
              <div
                className="space-y-1.5 rounded-md border border-border bg-background p-2.5 text-xs"
                data-testid="sign-dry-run-vy-advisory"
              >
                <p className="font-semibold text-foreground">{t('vyAdvisoryHeading')}</p>
                {props.vyState.vySummary ? (
                  <p className="text-foreground">{props.vyState.vySummary}</p>
                ) : null}
                {props.vyState.vyMissingTemplateFields && props.vyState.vyMissingTemplateFields.length > 0 ? (
                  <p className="text-foreground">
                    {t('vyTemplateMissingFields', {
                      count: props.vyState.vyMissingTemplateFields.length,
                      fields: props.vyState.vyMissingTemplateFields.join(', '),
                    })}
                  </p>
                ) : null}
                {props.vyState.vyLogicSuggestions && props.vyState.vyLogicSuggestions.length > 0 ? (
                  <div className="space-y-1">
                    <p className="text-foreground">
                      {t('vyLogicSuggestionsCount', { count: props.vyState.vyLogicSuggestions.length })}
                    </p>
                    <ul className="list-disc space-y-0.5 pl-5 text-muted-foreground">
                      {props.vyState.vyLogicSuggestions.map((sug) => (
                        <li key={sug.fieldKey}>
                          <span className="font-mono text-foreground">{sug.fieldKey}</span>: {sug.reason}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </section>
    </div>
  );
}

export interface SignSignerDryRunDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly triggerRef?: { readonly current: HTMLElement | null } | undefined;
  readonly mode: 'envelope' | 'template';
  readonly envelopeId?: string | null | undefined;
  readonly envelopeStatus?: string | null | undefined;
  readonly templateId?: string | null | undefined;
  readonly title: string;
  readonly routingMode: SignRoutingMode;
  readonly sourceKind?: string | null | undefined;
  readonly roles: readonly DryRunRoleInput[];
  readonly fields: readonly DryRunFieldInput[];
  readonly documents: readonly DryRunDocumentInput[];
  readonly deposit?: DryRunDepositInput | null | undefined;
  readonly canWrite?: boolean | undefined;
  readonly hasUnsavedChanges?: boolean | undefined;
}

export function SignSignerDryRunDialog({
  open,
  onOpenChange,
  triggerRef,
  mode,
  envelopeId,
  envelopeStatus,
  templateId,
  title,
  routingMode,
  sourceKind,
  roles,
  fields,
  documents,
  deposit,
  canWrite = false,
  hasUnsavedChanges = false,
}: SignSignerDryRunDialogProps) {
  const t = useTranslations('sign.signerDryRun');
  const common = useTranslations('common');
  const locale = useLocale();

  const isConfidential = isDryRunConfidentialSource(sourceKind);
  const aiAvailability = useAiAvailability('sign', { enabled: open && canWrite && !isConfidential });
  const aiOffOrBudgetStop = aiAvailability.status === 'off' || aiAvailability.status === 'budgetStop';

  const [activeRoleId, setActiveRoleId] = useState<string | null>(() => roles[0]?.id ?? null);
  const [viewport, setViewport] = useState<DryRunViewport>('desktop');
  const [previewLanguage, setPreviewLanguage] = useState<DryRunLanguage>(() => normalizeDryRunLanguage(locale));
  const [samples, setSamples] = useState<Record<string, DryRunSampleValue>>(() =>
    buildInitialDryRunSamples(fields),
  );
  const [announcement, setAnnouncement] = useState('');
  const [vyState, setVyState] = useState<DryRunVyCheckState>({ phase: 'idle' });

  const entityKey = `${mode}:${envelopeId ?? ''}:${templateId ?? ''}`;
  const wasOpenRef = useRef(open);
  const prevEntityKeyRef = useRef(entityKey);
  const checkSeqRef = useRef(0);

  // Reset in-memory state on each fresh dialog open or entity switch, and restore trigger focus cleanly on close.
  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    const entityChanged = prevEntityKeyRef.current !== entityKey;
    wasOpenRef.current = open;
    prevEntityKeyRef.current = entityKey;
    if ((open && !wasOpen) || (open && entityChanged)) {
      checkSeqRef.current += 1;
      setActiveRoleId(roles[0]?.id ?? null);
      setViewport('desktop');
      setPreviewLanguage(normalizeDryRunLanguage(locale));
      setSamples(buildInitialDryRunSamples(fields));
      setAnnouncement('');
      setVyState({ phase: 'idle' });
      return;
    }
    if (!open && wasOpen) {
      checkSeqRef.current += 1;
      const triggerEl = triggerRef?.current;
      if (triggerEl && typeof document !== 'undefined' && document.activeElement !== triggerEl) {
        triggerEl.focus();
      }
    }
  }, [open, entityKey, fields, locale, roles, triggerRef]);

  // Keep activeRoleId valid if roles change while open.
  useEffect(() => {
    if (!open) return;
    if (roles.length === 0) {
      if (activeRoleId !== null) setActiveRoleId(null);
      return;
    }
    if (!activeRoleId || !roles.some((r) => r.id === activeRoleId)) {
      setActiveRoleId(roles[0]!.id);
    }
  }, [open, roles, activeRoleId]);

  const handleSelectRole = (roleId: string) => {
    setActiveRoleId(roleId);
    const chosen = roles.find((r) => r.id === roleId);
    const name = chosen?.name?.trim() || chosen?.roleLabel?.trim() || roleId;
    setAnnouncement(t('announceRoleSwitched', { role: name }));
  };

  const handleSelectViewport = (nextViewport: DryRunViewport) => {
    setViewport(nextViewport);
    setAnnouncement(
      t('announceViewportSwitched', {
        viewport: nextViewport === 'phone' ? t('viewportPhone') : t('viewportDesktop'),
      }),
    );
  };

  const handleSelectLanguage = (nextLang: DryRunLanguage) => {
    setPreviewLanguage(nextLang);
    setAnnouncement(
      t('announceLanguageSwitched', {
        lang: nextLang === 'en' ? t('langEn') : t('langVi'),
      }),
    );
  };

  const handleUpdateSample = (fieldId: string, patch: DryRunSampleValue) => {
    setSamples((prev) => ({
      ...prev,
      [fieldId]: { ...prev[fieldId], ...patch },
    }));
  };

  const handleResetSamples = () => {
    setSamples(buildInitialDryRunSamples(fields));
    setAnnouncement(t('announceSamplesReset'));
  };

  const handleRunVyCheck = async () => {
    if (vyState.phase === 'loading') return;
    const seq = ++checkSeqRef.current;

    const deterministic = runDryRunDeterministicFlowCheck({
      roles,
      fields,
      routingMode,
      deposit,
      sourceKind,
      samples,
    });

    // Strict confidential refusal: never send hr_contract or meeting_minutes to AI endpoints.
    if (isConfidential) {
      setVyState({
        phase: 'ready',
        source: 'confidential',
        deterministic,
      });
      setAnnouncement(t('announceFlowChecked', { count: String(deterministic.findings.length) }));
      return;
    }

    if (!canWrite || aiOffOrBudgetStop || (mode === 'template' ? !templateId : !envelopeId)) {
      setVyState({
        phase: 'ready',
        source: 'deterministic',
        deterministic,
      });
      setAnnouncement(t('announceFlowChecked', { count: String(deterministic.findings.length) }));
      return;
    }

    setVyState({ phase: 'loading', deterministic });

    try {
      if (mode === 'template' && templateId) {
        // omitTitle: prevents leaking any counterparty name saved in a template title (#8426).
        const suggested = await signApi.suggestTemplateFields({
          templateId,
          language: previewLanguage,
          omitTitle: true,
        });
        if (checkSeqRef.current !== seq) return;
        const targetRole = pickSuggestionTargetRole(roles);
        const missing = missingSuggestedTemplateFields(
          fields.map((f) => ({
            fieldKey: f.fieldKey ?? null,
            fieldType: f.fieldType,
            label: f.label,
            templateRoleId: f.signerId,
          })),
          suggested.fields,
          targetRole?.id ?? null,
        );
        const missingLabels = missing.map((item) => item.label || item.fieldKey);
        setVyState({
          phase: 'ready',
          source: suggested.source === 'ai' ? 'ai' : 'deterministic',
          deterministic,
          vyMissingTemplateFields: missingLabels,
          vySummary: missingLabels.length === 0 && suggested.source === 'ai' ? t('vyTemplateAllCovered') : null,
        });
        setAnnouncement(t('announceFlowChecked', { count: String(deterministic.findings.length) }));
        return;
      }

      if (mode === 'envelope' && envelopeId) {
        if (envelopeStatus === 'draft' && fields.length >= 2) {
          const logicRes = await signApi.suggestAiLogic(envelopeId);
          if (checkSeqRef.current !== seq) return;
          const advisories: DryRunVyLogicAdvisory[] = logicRes.suggestions.map((s) => ({
            fieldKey: s.fieldKey,
            reason: s.reason,
          }));
          setVyState({
            phase: 'ready',
            source: logicRes.ai === 'used' ? 'ai' : 'deterministic',
            deterministic,
            vyLogicSuggestions: advisories,
          });
          setAnnouncement(t('announceFlowChecked', { count: String(deterministic.findings.length) }));
          return;
        }

        const intakeRes = await signApi.checkIntake({
          envelopeId,
          language: previewLanguage,
        });
        if (checkSeqRef.current !== seq) return;
        setVyState({
          phase: 'ready',
          source: intakeRes.ai === 'used' ? 'ai' : 'deterministic',
          deterministic,
          vySummary: intakeRes.ai === 'used' ? intakeRes.summary : null,
        });
        setAnnouncement(t('announceFlowChecked', { count: String(deterministic.findings.length) }));
        return;
      }

      setVyState({ phase: 'ready', source: 'deterministic', deterministic });
      setAnnouncement(t('announceFlowChecked', { count: String(deterministic.findings.length) }));
    } catch {
      if (checkSeqRef.current !== seq) return;
      setVyState({
        phase: 'ready',
        source: 'deterministic',
        deterministic,
        vyFailedFallback: true,
      });
      setAnnouncement(t('announceFlowChecked', { count: String(deterministic.findings.length) }));
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto overflow-x-hidden sm:max-w-3xl"
        closeLabel={common('close')}
        {...(triggerRef ? { finalFocus: () => triggerRef.current ?? true } : {})}
        data-testid="sign-signer-dry-run-dialog"
      >
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle className="text-base [overflow-wrap:anywhere]">{t('dialogTitle')}</DialogTitle>
            <Badge variant="warning" className="text-xs">
              {t('simulationBadge')}
            </Badge>
          </div>
          <DialogDescription className="text-xs [overflow-wrap:anywhere]">
            {t('dialogDescription')}
          </DialogDescription>
        </DialogHeader>

        <SignSignerDryRunView
          roles={roles}
          activeRoleId={activeRoleId}
          onSelectRole={handleSelectRole}
          viewport={viewport}
          onSelectViewport={handleSelectViewport}
          previewLanguage={previewLanguage}
          onSelectLanguage={handleSelectLanguage}
          fields={fields}
          documents={documents}
          fallbackTitle={title}
          routingMode={routingMode}
          sourceKind={sourceKind}
          deposit={deposit}
          samples={samples}
          onUpdateSample={handleUpdateSample}
          onResetSamples={handleResetSamples}
          announcement={announcement}
          vyState={vyState}
          aiOffOrBudgetStop={aiOffOrBudgetStop}
          hasUnsavedChanges={hasUnsavedChanges}
          onRunVyCheck={() => void handleRunVyCheck()}
        />

        <DialogFooter className="border-t border-border/60 pt-3">
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => onOpenChange(false)}
            data-testid="sign-dry-run-close-btn"
          >
            {t('closeButton')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
