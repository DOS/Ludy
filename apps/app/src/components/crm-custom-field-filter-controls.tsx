// SPDX-License-Identifier: AGPL-3.0-only
// Compact Saved View custom-field filter builder for CRM Contacts/Companies and Deals "More filters" popovers (#12122).
// Renders nothing when the organization has no active custom fields for the entity type, keeping default screens uncluttered.
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  CRM_CUSTOM_FIELD_TEXT_MAX,
  parseCustomFieldManualInput,
  type CrmCustomFieldDefinition,
  type FilterCondition,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { PHONE_TARGET } from '../lib/touch-target.ts';

export function buildCustomFieldNameMap(
  definitions: readonly CrmCustomFieldDefinition[],
  base?: ReadonlyMap<string, string>,
): Map<string, string> {
  const map = new Map<string, string>(base ? base.entries() : []);
  if (!Array.isArray(definitions)) return map;
  for (const def of definitions) {
    const fieldKey = `cf:${def.id}`;
    map.set(fieldKey, def.name);
    if (def.fieldType === 'select') {
      for (const opt of def.options ?? []) {
        map.set(`${fieldKey}:${opt.key}`, opt.label);
      }
    }
  }
  return map;
}

export function CrmCustomFieldFilterControls({
  definitions,
  rest,
  onChange,
  idPrefix,
}: {
  definitions: readonly CrmCustomFieldDefinition[];
  rest: readonly FilterCondition[];
  onChange: (nextRest: FilterCondition[]) => void;
  idPrefix: string;
}) {
  const t = useTranslations('crmCustomFields.filters');
  const [selectedFieldId, setSelectedFieldId] = useState('');
  const [op, setOp] = useState<'is' | 'contains' | 'is_empty'>('is');
  const [val, setVal] = useState('');

  const safeDefs: readonly CrmCustomFieldDefinition[] = Array.isArray(definitions) ? definitions : [];
  if (safeDefs.length === 0) return null;

  const selectedDef = safeDefs.find((d) => d.id === selectedFieldId) ?? null;

  const allowedOps: readonly ('is' | 'contains' | 'is_empty')[] =
    selectedDef?.fieldType === 'text'
      ? ['contains', 'is', 'is_empty']
      : ['is', 'is_empty'];

  const effectiveOp = allowedOps.includes(op) ? op : allowedOps[0]!;

  const normalizedFilterValue = (() => {
    if (!selectedDef || effectiveOp === 'is_empty') return { ok: true as const, value: null as string | boolean | null };
    if (selectedDef.fieldType === 'boolean') {
      return val === 'true' || val === 'false'
        ? { ok: true as const, value: val === 'true' }
        : { ok: false as const };
    }
    const trimmed = val.trim();
    if (trimmed === '') return { ok: false as const };
    if (selectedDef.fieldType === 'number' || selectedDef.fieldType === 'decimal' || selectedDef.fieldType === 'date') {
      const parsed = parseCustomFieldManualInput(selectedDef, trimmed);
      return parsed.ok && parsed.value !== null
        ? { ok: true as const, value: parsed.value }
        : { ok: false as const };
    }
    if (selectedDef.fieldType === 'text' && trimmed.length > CRM_CUSTOM_FIELD_TEXT_MAX) {
      return { ok: false as const };
    }
    return { ok: true as const, value: trimmed };
  })();

  const canAdd = selectedDef !== null && normalizedFilterValue.ok;

  const handleAdd = () => {
    if (!selectedDef || !normalizedFilterValue.ok) return;
    const field = `cf:${selectedDef.id}`;
    let condition: FilterCondition;
    if (effectiveOp === 'is_empty') {
      condition = { field, op: 'is_empty' };
    } else if (selectedDef.fieldType === 'boolean') {
      condition = { field, op: 'is', value: normalizedFilterValue.value === true };
    } else {
      condition = { field, op: effectiveOp, value: String(normalizedFilterValue.value ?? '') };
    }
    const filtered = rest.filter((c) => c.field !== field);
    onChange([...filtered, condition]);
    setVal('');
  };

  return (
    <div className="space-y-2 border-t border-border/70 pt-3" data-testid={`${idPrefix}-cf-filter-controls`}>
      <p className="text-xs font-medium text-subtle-foreground">{t('heading')}</p>
      <div className="flex flex-col gap-1">
        <Label htmlFor={`${idPrefix}-cf-field`} className="text-xs text-subtle-foreground">
          {t('fieldLabel')}
        </Label>
        <NativeSelect
          id={`${idPrefix}-cf-field`}
          size="sm"
          value={selectedFieldId}
          onChange={(e) => {
            const nextId = e.target.value;
            setSelectedFieldId(nextId);
            setVal('');
            const nextDef = safeDefs.find((d) => d.id === nextId);
            setOp(nextDef?.fieldType === 'text' ? 'contains' : 'is');
          }}
          data-testid={`${idPrefix}-cf-field-select`}
        >
          <NativeSelectOption value="">{t('fieldPlaceholder')}</NativeSelectOption>
          {safeDefs.map((def) => (
            <NativeSelectOption key={def.id} value={def.id}>
              {def.name}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>

      {selectedDef && (
        <>
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${idPrefix}-cf-op`} className="text-xs text-subtle-foreground">
              {t('opLabel')}
            </Label>
            <NativeSelect
              id={`${idPrefix}-cf-op`}
              size="sm"
              value={effectiveOp}
              onChange={(e) => setOp(e.target.value as 'is' | 'contains' | 'is_empty')}
              data-testid={`${idPrefix}-cf-op-select`}
            >
              {allowedOps.map((o) => (
                <NativeSelectOption key={o} value={o}>
                  {t(`ops.${o}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          {effectiveOp !== 'is_empty' && (
            <div className="flex flex-col gap-1">
              <Label htmlFor={`${idPrefix}-cf-value`} className="text-xs text-subtle-foreground">
                {t('valueLabel')}
              </Label>
              {selectedDef.fieldType === 'select' ? (
                <NativeSelect
                  id={`${idPrefix}-cf-value`}
                  size="sm"
                  value={val}
                  onChange={(e) => setVal(e.target.value)}
                  data-testid={`${idPrefix}-cf-value-select`}
                >
                  <NativeSelectOption value="">{t('fieldPlaceholder')}</NativeSelectOption>
                  {(selectedDef.options ?? []).map((opt) => (
                    <NativeSelectOption key={opt.key} value={opt.key}>
                      {opt.label}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              ) : selectedDef.fieldType === 'boolean' ? (
                <NativeSelect
                  id={`${idPrefix}-cf-value`}
                  size="sm"
                  value={val}
                  onChange={(e) => setVal(e.target.value)}
                  data-testid={`${idPrefix}-cf-value-select`}
                >
                  <NativeSelectOption value="">{t('fieldPlaceholder')}</NativeSelectOption>
                  <NativeSelectOption value="true">{t('yes')}</NativeSelectOption>
                  <NativeSelectOption value="false">{t('no')}</NativeSelectOption>
                </NativeSelect>
              ) : (
                <Input
                  id={`${idPrefix}-cf-value`}
                  type={selectedDef.fieldType === 'date' ? 'date' : 'text'}
                  inputMode={
                    selectedDef.fieldType === 'number'
                      ? 'numeric'
                      : selectedDef.fieldType === 'decimal'
                        ? 'decimal'
                        : 'text'
                  }
                  maxLength={selectedDef.fieldType === 'text' ? CRM_CUSTOM_FIELD_TEXT_MAX : undefined}
                  value={val}
                  onChange={(e) => setVal(e.target.value)}
                  data-testid={`${idPrefix}-cf-value-input`}
                />
              )}
            </div>
          )}

          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            disabled={!canAdd}
            onClick={handleAdd}
            data-testid={`${idPrefix}-cf-add-button`}
          >
            {t('addCondition')}
          </Button>
        </>
      )}
    </div>
  );
}
