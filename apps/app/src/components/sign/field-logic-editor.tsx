// SPDX-License-Identifier: AGPL-3.0-only
// Conditional visibility and decimal.js formula builder for eSign draft & template fields (#5695).
import { useId, useMemo } from 'react';
import { useTranslations } from 'use-intl';
import {
  SIGN_CONDITION_MODES,
  SIGN_CONDITION_OPS,
  SIGN_CONDITION_RULES_MAX,
  SIGN_FIELD_KEY_PATTERN,
  SIGN_FORMULA_CURRENCIES,
  SIGN_FORMULA_DECIMALS,
  SIGN_FORMULA_EXPRESSION_MAX,
  SIGN_UNCONDITIONAL_FIELD_TYPES,
  evaluateSignFieldLogic,
  formatSignNumericValue,
  isValidSignFieldKey,
  parseSignFormulaAst,
  validateSignFieldLogicGraph,
  type SignConditionMode,
  type SignConditionOp,
  type SignFieldCondition,
  type SignFieldConditionRule,
  type SignFieldFormula,
  type SignFormulaCurrency,
  type SignFormulaDecimals,
  type SignPricingTableConfig,
} from '@ludy/kernel-contract';
import { type SignFieldType } from '../../lib/sign-fields.ts';
import { Decimal } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';

export interface FieldLogicOwnerInfo {
  id: string;
  label: string;
  routingOrder: number;
}

export interface FieldLogicItem {
  localId: string;
  ownerId: string;
  fieldType: SignFieldType;
  label: string | null;
  options?: readonly string[] | SignPricingTableConfig | null | undefined;
  fieldKey?: string | null | undefined;
  condition?: SignFieldCondition | null | undefined;
  formula?: SignFieldFormula | null | undefined;
}

export interface FieldLogicEditorProps {
  field: FieldLogicItem;
  allFields: readonly FieldLogicItem[];
  owners: readonly FieldLogicOwnerInfo[];
  routingMode: 'parallel' | 'sequential';
  onChangeFieldKey: (fieldKey: string | null) => void;
  onChangeCondition: (condition: SignFieldCondition | null) => void;
  onChangeFormula: (formula: SignFieldFormula | null) => void;
}

function opNeedsValue(op: SignConditionOp): boolean {
  return op !== 'is_checked' && op !== 'is_unchecked' && op !== 'is_filled' && op !== 'is_empty';
}

function defaultRuleForTarget(target: FieldLogicItem): SignFieldConditionRule {
  if (target.fieldType === 'checkbox') {
    return { fieldKey: target.fieldKey ?? '', op: 'is_checked' };
  }
  if (target.fieldType === 'number' || target.fieldType === 'formula' || target.fieldType === 'pricing_table') {
    return { fieldKey: target.fieldKey ?? '', op: 'gt', value: '0' };
  }
  return { fieldKey: target.fieldKey ?? '', op: 'is_filled' };
}

export function FieldLogicEditor({
  field,
  allFields,
  owners,
  routingMode,
  onChangeFieldKey,
  onChangeCondition,
  onChangeFormula,
}: FieldLogicEditorProps) {
  const t = useTranslations('sign');
  const keyInputId = useId();
  const condToggleId = useId();
  const modeSelectId = useId();
  const formulaExprId = useId();
  const decimalsSelectId = useId();
  const currencySelectId = useId();

  const ownerMap = useMemo(() => {
    const map = new Map<string, FieldLogicOwnerInfo>();
    for (const o of owners) {
      map.set(o.id, o);
    }
    return map;
  }, [owners]);

  const currentOwner = ownerMap.get(field.ownerId);
  const currentOrder = currentOwner?.routingOrder ?? 1;

  const trimmedKey = (field.fieldKey ?? '').trim();
  const keyFormatInvalid = trimmedKey.length > 0 && !isValidSignFieldKey(trimmedKey);
  const keyDuplicate = useMemo(() => {
    if (!trimmedKey) return false;
    return allFields.some(
      (other) => other.localId !== field.localId && (other.fieldKey ?? '').trim() === trimmedKey,
    );
  }, [allFields, field.localId, trimmedKey]);

  const eligibleSourceFields = useMemo(() => {
    return allFields.filter((other) => {
      if (other.localId === field.localId) return false;
      const otherKey = (other.fieldKey ?? '').trim();
      if (!otherKey || !SIGN_FIELD_KEY_PATTERN.test(otherKey)) return false;
      if (other.ownerId === field.ownerId) return true;
      if (routingMode === 'parallel') return false;
      const otherOrder = ownerMap.get(other.ownerId)?.routingOrder ?? 1;
      return otherOrder < currentOrder;
    });
  }, [allFields, currentOrder, field.localId, field.ownerId, ownerMap, routingMode]);

  const numericFormulaSources = useMemo(() => {
    return eligibleSourceFields.filter(
      (f) =>
        f.fieldType === 'number' ||
        f.fieldType === 'formula' ||
        f.fieldType === 'pricing_table' ||
        f.fieldType === 'checkbox',
    );
  }, [eligibleSourceFields]);

  const graphCheck = useMemo(() => {
    return validateSignFieldLogicGraph(
      allFields.map((f) => ({
        id: f.localId,
        fieldKey: f.fieldKey ?? null,
        fieldType: f.fieldType,
        ownerId: f.ownerId,
        routingOrder: ownerMap.get(f.ownerId)?.routingOrder ?? 1,
        condition: f.condition ?? null,
        formula: f.formula ?? null,
      })),
      { routingMode },
    );
  }, [allFields, ownerMap, routingMode]);

  const relevantGraphErrors = useMemo(() => {
    if (graphCheck.ok) return [];
    if (!trimmedKey) return graphCheck.errors;
    const filtered = graphCheck.errors.filter((err) => err.includes(`"${trimmedKey}"`) || err.includes('Cyclic'));
    return filtered.length > 0 ? filtered : graphCheck.errors;
  }, [graphCheck.errors, graphCheck.ok, trimmedKey]);

  const isUnconditionalType = SIGN_UNCONDITIONAL_FIELD_TYPES.has(field.fieldType);
  const currentFormula: SignFieldFormula = field.formula ?? {
    expression: '',
    decimals: 0,
    currency: 'VND',
  };

  const parsedFormula = useMemo(() => {
    if (field.fieldType !== 'formula') return null;
    const expr = currentFormula.expression.trim();
    if (!expr) return null;
    return parseSignFormulaAst(expr);
  }, [currentFormula.expression, field.fieldType]);

  const samplePreview = useMemo(() => {
    if (field.fieldType !== 'formula' || !currentFormula.expression.trim()) return null;
    if (parsedFormula && !parsedFormula.ok) {
      return { ok: false as const, message: parsedFormula.error };
    }
    const sampleAnswers: Record<string, { valueText?: string; valueChecked?: boolean }> = {};
    for (const src of allFields) {
      if (src.localId === field.localId) continue;
      if (src.fieldType === 'checkbox') {
        sampleAnswers[src.localId] = { valueChecked: true };
      } else if (src.fieldType === 'number') {
        sampleAnswers[src.localId] = { valueText: '100000' };
      } else if (src.fieldType === 'text' || src.fieldType === 'dropdown' || src.fieldType === 'radio') {
        sampleAnswers[src.localId] = {
          valueText: Array.isArray(src.options) ? (src.options[0] ?? '100000') : '100000',
        };
      }
    }
    const evalResult = evaluateSignFieldLogic({
      fields: allFields.map((f) => ({
        id: f.localId,
        fieldKey: f.fieldKey ?? null,
        fieldType: f.fieldType,
        required: false,
        condition: f.condition ?? null,
        formula: f.localId === field.localId ? currentFormula : (f.formula ?? null),
      })),
      answers: sampleAnswers,
      Decimal,
    });
    const errCode = evalResult.formulaErrors[field.localId];
    if (errCode) {
      return { ok: false as const, message: errCode };
    }
    const computed = evalResult.computedFormulas[field.localId];
    if (computed === undefined) {
      return null;
    }
    return {
      ok: true as const,
      formatted: formatSignNumericValue(computed, {
        decimals: currentFormula.decimals,
        currency: currentFormula.currency ?? 'VND',
      }),
    };
  }, [allFields, currentFormula, field.fieldType, field.localId, parsedFormula]);

  const handleToggleCondition = (checked: boolean) => {
    if (isUnconditionalType) return;
    if (!checked) {
      onChangeCondition(null);
      return;
    }
    const firstTarget = eligibleSourceFields[0];
    if (!firstTarget) return;
    onChangeCondition({
      mode: 'all',
      rules: [defaultRuleForTarget(firstTarget)],
    });
  };

  const handleUpdateMode = (mode: SignConditionMode) => {
    if (!field.condition) return;
    onChangeCondition({ ...field.condition, mode });
  };

  const handleUpdateRule = (index: number, patch: Partial<SignFieldConditionRule>) => {
    if (!field.condition) return;
    const nextRules = field.condition.rules.map((rule, idx) => {
      if (idx !== index) return rule;
      const merged: SignFieldConditionRule = { ...rule, ...patch };
      if (!opNeedsValue(merged.op)) {
        return { fieldKey: merged.fieldKey, op: merged.op };
      }
      return {
        fieldKey: merged.fieldKey,
        op: merged.op,
        value: merged.value ?? (merged.op === 'equals' || merged.op === 'not_equals' ? '' : '0'),
      };
    });
    onChangeCondition({ ...field.condition, rules: nextRules });
  };

  const handleAddRule = () => {
    if (!field.condition || field.condition.rules.length >= SIGN_CONDITION_RULES_MAX) return;
    const firstTarget = eligibleSourceFields[0];
    if (!firstTarget) return;
    onChangeCondition({
      ...field.condition,
      rules: [...field.condition.rules, defaultRuleForTarget(firstTarget)],
    });
  };

  const handleRemoveRule = (index: number) => {
    if (!field.condition) return;
    const nextRules = field.condition.rules.filter((_, idx) => idx !== index);
    if (nextRules.length === 0) {
      onChangeCondition(null);
      return;
    }
    onChangeCondition({ ...field.condition, rules: nextRules });
  };

  const handleApplyTaxIdPreset = () => {
    if (isUnconditionalType) return;
    const checkboxTarget =
      eligibleSourceFields.find((f) => f.fieldType === 'checkbox') ?? eligibleSourceFields[0];
    if (!checkboxTarget) return;
    onChangeCondition({
      mode: 'all',
      rules: [defaultRuleForTarget(checkboxTarget)],
    });
  };

  const handleInsertChip = (chipKey: string) => {
    const base = currentFormula.expression;
    const needsSpace = base.length > 0 && !/[\s(,+*/-]$/.test(base);
    const nextExpr = `${base}${needsSpace ? ' + ' : ''}${chipKey}`.slice(0, SIGN_FORMULA_EXPRESSION_MAX);
    onChangeFormula({ ...currentFormula, expression: nextExpr });
  };

  const handleApplyFormulaPreset = (kind: 'subtotal' | 'vat8' | 'vat10' | 'grand_total') => {
    const numberKeys = eligibleSourceFields
      .filter(
        (f) => f.fieldType === 'number' || f.fieldType === 'formula' || f.fieldType === 'pricing_table',
      )
      .map((f) => f.fieldKey!)
      .filter(Boolean);
    const baseKey =
      numberKeys.find((k) => k.includes('tam_tinh') || k.includes('subtotal')) ?? numberKeys[0] ?? 'tam_tinh';

    let nextExpr = '';
    if (kind === 'subtotal') {
      if (numberKeys.length >= 2) {
        const qtyKey = numberKeys.find((k) => k.includes('so_luong') || k.includes('qty'));
        const priceKey = numberKeys.find((k) => k.includes('don_gia') || k.includes('price'));
        if (qtyKey && priceKey) {
          nextExpr = `${priceKey} * ${qtyKey}`;
        } else {
          nextExpr = `SUM(${numberKeys.slice(0, 6).join(', ')})`;
        }
      } else {
        nextExpr = `${baseKey} * 1`;
      }
    } else if (kind === 'vat8') {
      nextExpr = `VAT(${baseKey}, 8)`;
    } else if (kind === 'vat10') {
      nextExpr = `VAT(${baseKey}, 10)`;
    } else {
      const vatKey = numberKeys.find((k) => k.includes('vat') || k.includes('thue'));
      nextExpr = vatKey ? `${baseKey} + ${vatKey}` : `ROUND(${baseKey} + VAT(${baseKey}, 8), 0)`;
    }

    onChangeFormula({
      ...currentFormula,
      expression: nextExpr.slice(0, SIGN_FORMULA_EXPRESSION_MAX),
    });
  };

  return (
    <div className="space-y-3 border-t border-border pt-3">
      <div className="text-xs font-medium text-foreground">{t('fields.logic.sectionTitle')}</div>

      {/* Field Key */}
      <div>
        <Label htmlFor={keyInputId} className="text-xs text-muted-foreground">
          {t('fields.fieldKeyLabel')}
        </Label>
        <Input
          id={keyInputId}
          value={field.fieldKey ?? ''}
          maxLength={64}
          onChange={(e) => {
            const raw = e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '');
            onChangeFieldKey(raw.length > 0 ? raw : null);
          }}
          placeholder="don_gia"
          className="mt-1 min-h-11 font-mono text-xs"
        />
        <p className="mt-1 text-xs text-muted-foreground">{t('fields.fieldKeyHint')}</p>
        {keyFormatInvalid && (
          <p className="mt-1 text-xs text-destructive">{t('fields.fieldKeyInvalid')}</p>
        )}
        {keyDuplicate && (
          <p className="mt-1 text-xs text-destructive">{t('fields.fieldKeyDuplicate')}</p>
        )}
      </div>

      {/* Conditional Visibility */}
      <div className="space-y-2 rounded-md border border-border bg-muted/30 p-2.5">
        {isUnconditionalType ? (
          <p className="text-xs text-muted-foreground">{t('fields.logic.conditionLockedNote')}</p>
        ) : (
          <>
            <div className="flex min-h-11 items-center gap-2">
              <Checkbox
                id={condToggleId}
                checked={Boolean(field.condition)}
                disabled={eligibleSourceFields.length === 0 && !field.condition}
                onCheckedChange={(checked) => handleToggleCondition(checked === true)}
              />
              <Label htmlFor={condToggleId} className="cursor-pointer text-xs text-foreground">
                {t('fields.logic.conditionToggle')}
              </Label>
            </div>

            {eligibleSourceFields.length === 0 && !field.condition && (
              <p className="text-xs text-muted-foreground">{t('fields.logic.needSourceFieldsHint')}</p>
            )}

            {eligibleSourceFields.length > 0 && !field.condition && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 text-xs"
                onClick={handleApplyTaxIdPreset}
              >
                {t('fields.logic.presetTaxIdCond')}
              </Button>
            )}

            {field.condition && (
              <div className="space-y-2">
                <div>
                  <Label htmlFor={modeSelectId} className="text-xs text-muted-foreground">
                    {t('fields.logic.conditionModeLabel')}
                  </Label>
                  <NativeSelect
                    id={modeSelectId}
                    value={field.condition.mode}
                    onChange={(e) => handleUpdateMode(e.target.value as SignConditionMode)}
                    className="mt-1 min-h-11 text-xs"
                  >
                    {SIGN_CONDITION_MODES.map((m) => (
                      <NativeSelectOption key={m} value={m}>
                        {m === 'all' ? t('fields.logic.conditionModeAll') : t('fields.logic.conditionModeAny')}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>

                {field.condition.rules.map((rule, idx) => {
                  const ruleFieldId = `${condToggleId}-field-${idx}`;
                  const ruleOpId = `${condToggleId}-op-${idx}`;
                  const ruleValId = `${condToggleId}-val-${idx}`;
                  const needsVal = opNeedsValue(rule.op);

                  return (
                    <div
                      key={`${rule.fieldKey}-${idx}`}
                      className="space-y-2 rounded border border-border bg-background p-2"
                    >
                      <div>
                        <Label htmlFor={ruleFieldId} className="text-xs text-muted-foreground">
                          {t('fields.logic.ruleFieldLabel')}
                        </Label>
                        <NativeSelect
                          id={ruleFieldId}
                          value={rule.fieldKey}
                          onChange={(e) => handleUpdateRule(idx, { fieldKey: e.target.value })}
                          className="mt-1 min-h-11 text-xs"
                        >
                          {eligibleSourceFields.map((src) => (
                            <NativeSelectOption key={src.localId} value={src.fieldKey ?? ''}>
                              {src.label ? `${src.label} (${src.fieldKey})` : src.fieldKey}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>

                      <div>
                        <Label htmlFor={ruleOpId} className="text-xs text-muted-foreground">
                          {t('fields.logic.ruleOpLabel')}
                        </Label>
                        <NativeSelect
                          id={ruleOpId}
                          value={rule.op}
                          onChange={(e) => handleUpdateRule(idx, { op: e.target.value as SignConditionOp })}
                          className="mt-1 min-h-11 text-xs"
                        >
                          {SIGN_CONDITION_OPS.map((op) => (
                            <NativeSelectOption key={op} value={op}>
                              {t(`fields.logic.ops.${op}`)}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>

                      {needsVal && (
                        <div>
                          <Label htmlFor={ruleValId} className="text-xs text-muted-foreground">
                            {t('fields.logic.ruleValueLabel')}
                          </Label>
                          <Input
                            id={ruleValId}
                            value={rule.value ?? ''}
                            onChange={(e) => handleUpdateRule(idx, { value: e.target.value })}
                            placeholder={t('fields.logic.ruleValuePlaceholder')}
                            className="mt-1 min-h-11 text-xs"
                          />
                        </div>
                      )}

                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11 text-xs text-destructive"
                        onClick={() => handleRemoveRule(idx)}
                      >
                        {t('fields.logic.removeRule')}
                      </Button>
                    </div>
                  );
                })}

                {field.condition.rules.length < SIGN_CONDITION_RULES_MAX && eligibleSourceFields.length > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 w-full text-xs"
                    onClick={handleAddRule}
                  >
                    {t('fields.logic.addRule')}
                  </Button>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {/* Formula Builder */}
      {field.fieldType === 'formula' && (
        <div className="space-y-2.5 rounded-md border border-border bg-muted/30 p-2.5">
          <div className="text-xs font-medium text-foreground">{t('fields.logic.formulaHeading')}</div>

          <div>
            <Label htmlFor={formulaExprId} className="text-xs text-muted-foreground">
              {t('fields.logic.formulaExpressionLabel')}
            </Label>
            <Input
              id={formulaExprId}
              value={currentFormula.expression}
              maxLength={SIGN_FORMULA_EXPRESSION_MAX}
              onChange={(e) =>
                onChangeFormula({
                  ...currentFormula,
                  expression: e.target.value,
                })
              }
              placeholder={t('fields.logic.formulaExpressionPlaceholder')}
              className="mt-1 min-h-11 font-mono text-xs"
            />
            <p className="mt-1 text-xs text-muted-foreground">{t('fields.logic.formulaFunctionsHint')}</p>
            {parsedFormula && !parsedFormula.ok && (
              <p className="mt-1 text-xs text-destructive">
                {t('fields.logic.previewError', { message: parsedFormula.error })}
              </p>
            )}
          </div>

          {numericFormulaSources.length > 0 && (
            <div className="space-y-1">
              <div className="text-xs text-muted-foreground">{t('fields.logic.formulaChipsLabel')}</div>
              <div className="flex flex-wrap gap-1.5">
                {numericFormulaSources.map((src) => (
                  <Button
                    key={src.localId}
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 px-2.5 font-mono text-xs"
                    onClick={() => handleInsertChip(src.fieldKey!)}
                  >
                    + {src.fieldKey}
                  </Button>
                ))}
              </div>
            </div>
          )}

          <div className="space-y-1">
            <div className="text-xs text-muted-foreground">{t('fields.logic.presetsHeading')}</div>
            <div className="grid grid-cols-2 gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 text-xs"
                onClick={() => handleApplyFormulaPreset('subtotal')}
              >
                {t('fields.logic.presetSubtotal')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 text-xs"
                onClick={() => handleApplyFormulaPreset('vat8')}
              >
                {t('fields.logic.presetVat8')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 text-xs"
                onClick={() => handleApplyFormulaPreset('vat10')}
              >
                {t('fields.logic.presetVat10')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 text-xs"
                onClick={() => handleApplyFormulaPreset('grand_total')}
              >
                {t('fields.logic.presetGrandTotal')}
              </Button>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div>
              <Label htmlFor={decimalsSelectId} className="text-xs text-muted-foreground">
                {t('fields.logic.formulaDecimalsLabel')}
              </Label>
              <NativeSelect
                id={decimalsSelectId}
                value={String(currentFormula.decimals)}
                onChange={(e) =>
                  onChangeFormula({
                    ...currentFormula,
                    decimals: Number(e.target.value) as SignFormulaDecimals,
                  })
                }
                className="mt-1 min-h-11 text-xs"
              >
                {SIGN_FORMULA_DECIMALS.map((d) => (
                  <NativeSelectOption key={d} value={String(d)}>
                    {d}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div>
              <Label htmlFor={currencySelectId} className="text-xs text-muted-foreground">
                {t('fields.logic.formulaCurrencyLabel')}
              </Label>
              <NativeSelect
                id={currencySelectId}
                value={currentFormula.currency ?? 'VND'}
                onChange={(e) =>
                  onChangeFormula({
                    ...currentFormula,
                    currency: e.target.value as SignFormulaCurrency,
                  })
                }
                className="mt-1 min-h-11 text-xs"
              >
                {SIGN_FORMULA_CURRENCIES.map((c) => (
                  <NativeSelectOption key={c} value={c}>
                    {t(`fields.logic.currencies.${c}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          {samplePreview && (
            <div className="rounded border border-border bg-background p-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">{t('fields.logic.previewLabel')}</span>
                <Badge variant={samplePreview.ok ? 'secondary' : 'destructive'} className="text-xs">
                  {samplePreview.ok
                    ? samplePreview.formatted
                    : t('fields.logic.previewError', { message: samplePreview.message })}
                </Badge>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">{t('fields.logic.previewSampleInputs')}</p>
            </div>
          )}
        </div>
      )}

      {relevantGraphErrors.length > 0 && (
        <div className="space-y-1 rounded border border-destructive/40 bg-destructive/5 p-2">
          {relevantGraphErrors.map((err, idx) => (
            <p key={idx} className="text-xs text-destructive">
              {err}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}
