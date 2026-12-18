// SPDX-License-Identifier: AGPL-3.0-only
// Wave 13 Slice 2 (#6620, Refs #6617): Project Custom Fields manager dialog, typed task editors,
// Kanban card pills, filter popover, and safe decimal/URL formatting helpers.
import { isImeComposing } from '../lib/ime.ts';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  PROJECT_CUSTOM_FIELDS_MAX,
  PROJECT_CUSTOM_FIELD_CURRENCY_PATTERN,
  PROJECT_CUSTOM_FIELD_DECIMAL_PATTERN,
  PROJECT_CUSTOM_FIELD_DEFAULT_CURRENCY,
  PROJECT_CUSTOM_FIELD_FILTER_MAX,
  PROJECT_CUSTOM_FIELD_NAME_MAX,
  PROJECT_CUSTOM_FIELD_OPTIONS_MAX,
  PROJECT_CUSTOM_FIELD_OPTION_COLORS,
  PROJECT_CUSTOM_FIELD_OPTION_LABEL_MAX,
  PROJECT_CUSTOM_FIELD_TEXT_MAX,
  PROJECT_CUSTOM_FIELD_TYPES,
  isRealCustomFieldCalendarDate,
  isValidSafeHttpUrl,
  normalizeSafeHttpUrl,
  type ProjectBulkCustomFieldUpdateItem,
  type ProjectCustomField,
  type ProjectCustomFieldAiFillSuggestion,
  type ProjectCustomFieldAiSchemaSuggestion,
  type ProjectCustomFieldFilter,
  type ProjectCustomFieldFilterOp,
  type ProjectCustomFieldOption,
  type ProjectCustomFieldOptionColor,
  type ProjectCustomFieldType,
  type ProjectCustomFieldWriteValue,
  type ProjectCustomFieldsSuggestFillResult,
  type ProjectCustomFieldsSuggestSchemaResult,
  type ProjectTaskCustomFieldValue,
} from '@ludy/kernel-contract';
import { money, toMoney } from '@ludy/l10n-vn';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { client, clientForOrg, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { PROJECT_LABEL_SWATCH, PROJECT_LABEL_TONE } from '../lib/projects.ts';
import {
  VN_SME_FIELD_PACKS,
  planFieldPackInstall,
  reorderCustomFieldIds,
  type ProjectCustomFieldPack,
} from '../lib/project-custom-field-presets.ts';
import { toast } from '../lib/toast.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { DateInput } from './date-input.tsx';
import { ErrorText } from './ui.tsx';

export const CUSTOM_FIELD_CURRENCIES = ['VND', 'USD', 'EUR', 'SGD', 'JPY', 'GBP'] as const;

export interface CustomFieldInputDraft {
  textValue: string;
  numericValue: string;
  currencyCode: string;
  dateValue: string;
  boolValue: boolean | null;
  optionKeys: string[];
}

export function emptyCustomFieldInputDraft(): CustomFieldInputDraft {
  return {
    textValue: '',
    numericValue: '',
    currencyCode: PROJECT_CUSTOM_FIELD_DEFAULT_CURRENCY,
    dateValue: '',
    boolValue: null,
    optionKeys: [],
  };
}

export function draftFromTaskCustomFieldValue(value?: ProjectTaskCustomFieldValue | null): CustomFieldInputDraft {
  if (!value) return emptyCustomFieldInputDraft();
  return {
    textValue: value.textValue ?? '',
    numericValue: value.numericValue ?? '',
    currencyCode: value.currencyCode ?? PROJECT_CUSTOM_FIELD_DEFAULT_CURRENCY,
    dateValue: value.dateValue ?? '',
    boolValue: value.boolValue,
    optionKeys: value.optionKeys ? [...value.optionKeys] : [],
  };
}

export function draftsEqualForField(
  fieldType: ProjectCustomFieldType,
  a: CustomFieldInputDraft,
  b: CustomFieldInputDraft,
): boolean {
  switch (fieldType) {
    case 'text':
    case 'url':
      return a.textValue.trim() === b.textValue.trim();
    case 'number':
      return a.numericValue.trim() === b.numericValue.trim();
    case 'money':
      return a.numericValue.trim() === b.numericValue.trim() && a.currencyCode === b.currencyCode;
    case 'date':
      return a.dateValue === b.dateValue;
    case 'checkbox':
      return a.boolValue === b.boolValue;
    case 'select':
    case 'multi_select': {
      const left = a.optionKeys.toSorted();
      const right = b.optionKeys.toSorted();
      return left.length === right.length && left.every((k, idx) => k === right[idx]);
    }
  }
}

export function validateCustomFieldDraft(
  fieldType: ProjectCustomFieldType,
  draft: CustomFieldInputDraft,
): 'url' | 'money' | null {
  if (fieldType === 'url') {
    const trimmed = draft.textValue.trim();
    if (trimmed && !isValidSafeHttpUrl(trimmed)) return 'url';
  }
  if (fieldType === 'number' || fieldType === 'money') {
    const trimmed = draft.numericValue.trim();
    if (trimmed && !PROJECT_CUSTOM_FIELD_DECIMAL_PATTERN.test(trimmed)) return 'money';
  }
  return null;
}

export function collectCreateCustomFieldsPayload(
  fields: readonly ProjectCustomField[],
  drafts: Readonly<Record<string, CustomFieldInputDraft>>,
): {
  items: ProjectBulkCustomFieldUpdateItem[];
  errors: Record<string, 'url' | 'money' | null>;
  hasError: boolean;
} {
  const items: ProjectBulkCustomFieldUpdateItem[] = [];
  const errors: Record<string, 'url' | 'money' | null> = {};
  let hasError = false;

  for (const field of fields) {
    const draft = drafts[field.id] ?? emptyCustomFieldInputDraft();
    const errKind = validateCustomFieldDraft(field.fieldType, draft);
    if (errKind !== null) {
      errors[field.id] = errKind;
      hasError = true;
      continue;
    }
    const writeValue = draftToCustomFieldWriteValue(field.fieldType, draft);
    if (writeValue !== null) {
      items.push({ fieldId: field.id, value: writeValue });
    }
  }

  return { items, errors, hasError };
}

export function draftToCustomFieldWriteValue(
  fieldType: ProjectCustomFieldType,
  draft: CustomFieldInputDraft,
): ProjectCustomFieldWriteValue | null {
  switch (fieldType) {
    case 'text': {
      const trimmed = draft.textValue.trim();
      return trimmed ? { textValue: trimmed } : null;
    }
    case 'url': {
      const trimmed = draft.textValue.trim();
      if (!trimmed) return null;
      const safe = normalizeSafeHttpUrl(trimmed);
      return safe ? { textValue: safe } : { textValue: trimmed };
    }
    case 'number': {
      const trimmed = draft.numericValue.trim();
      return trimmed ? { numericValue: toMoney(money(trimmed)) } : null;
    }
    case 'money': {
      const trimmed = draft.numericValue.trim();
      if (!trimmed) return null;
      const currency = PROJECT_CUSTOM_FIELD_CURRENCY_PATTERN.test(draft.currencyCode.trim().toUpperCase())
        ? draft.currencyCode.trim().toUpperCase()
        : PROJECT_CUSTOM_FIELD_DEFAULT_CURRENCY;
      return { numericValue: toMoney(money(trimmed)), currencyCode: currency };
    }
    case 'date': {
      const trimmed = draft.dateValue.trim();
      return trimmed ? { dateValue: trimmed } : null;
    }
    case 'checkbox':
      return draft.boolValue === null ? null : { boolValue: draft.boolValue };
    case 'select':
    case 'multi_select':
      return draft.optionKeys.length > 0 ? { optionKeys: [...new Set(draft.optionKeys)] } : null;
  }
}

export function formatCustomFieldMoneyDisplay(numericValue: string, currencyCode?: string | null): string {
  const canonical = PROJECT_CUSTOM_FIELD_DECIMAL_PATTERN.test(numericValue.trim())
    ? toMoney(money(numericValue))
    : numericValue.trim();
  const negative = canonical.startsWith('-');
  const unsigned = negative ? canonical.slice(1) : canonical;
  const [intPart = '0', fracPart] = unsigned.split('.');
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const formatted = `${negative ? '-' : ''}${grouped}${fracPart ? `.${fracPart}` : ''}`;
  return currencyCode ? `${formatted} ${currencyCode}` : formatted;
}

export function formatCustomFieldValueText(
  value: ProjectTaskCustomFieldValue,
  field: ProjectCustomField | undefined,
  labels: { boolTrue: string; boolFalse: string },
  formatDate?: (iso: string) => string,
): { text: string; url?: string; options?: ProjectCustomFieldOption[] } | null {
  switch (value.fieldType) {
    case 'text':
      return value.textValue ? { text: value.textValue } : null;
    case 'url': {
      if (!value.textValue) return null;
      const safe = normalizeSafeHttpUrl(value.textValue);
      return safe ? { text: safe, url: safe } : null;
    }
    case 'number':
      return value.numericValue !== null ? { text: formatCustomFieldMoneyDisplay(value.numericValue, null) } : null;
    case 'money':
      return value.numericValue !== null
        ? { text: formatCustomFieldMoneyDisplay(value.numericValue, value.currencyCode ?? PROJECT_CUSTOM_FIELD_DEFAULT_CURRENCY) }
        : null;
    case 'date':
      if (!value.dateValue) return null;
      return { text: formatDate ? formatDate(value.dateValue) : value.dateValue };
    case 'checkbox':
      if (value.boolValue === null) return null;
      return { text: value.boolValue ? labels.boolTrue : labels.boolFalse };
    case 'select':
    case 'multi_select': {
      const keys = value.optionKeys ?? [];
      if (keys.length === 0) return null;
      const optionByKey = new Map((field?.options ?? []).map((o) => [o.key, o]));
      const resolved = keys.map(
        (key) => optionByKey.get(key) ?? { key, label: key, colorToken: 'neutral' as ProjectCustomFieldOptionColor },
      );
      return {
        text: resolved.map((o) => o.label).join(', '),
        options: resolved,
      };
    }
  }
}

export function defaultFilterOpForFieldType(fieldType: ProjectCustomFieldType): ProjectCustomFieldFilterOp {
  switch (fieldType) {
    case 'text':
    case 'url':
      return 'contains';
    case 'number':
    case 'money':
    case 'date':
    case 'checkbox':
      return 'eq';
    case 'select':
    case 'multi_select':
      return 'in';
  }
}

export function filterOpsForFieldType(fieldType: ProjectCustomFieldType): readonly ProjectCustomFieldFilterOp[] {
  switch (fieldType) {
    case 'text':
    case 'url':
      return ['contains', 'eq', 'is_empty', 'is_not_empty'];
    case 'number':
    case 'money':
      return ['eq', 'gte', 'lte', 'is_empty', 'is_not_empty'];
    case 'date':
      return ['eq', 'before', 'after', 'is_empty', 'is_not_empty'];
    case 'select':
    case 'multi_select':
      return ['in', 'is_empty', 'is_not_empty'];
    case 'checkbox':
      return ['eq', 'is_empty', 'is_not_empty'];
  }
}

function optionKeyFromLabel(label: string, index: number): string {
  const ascii = label
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const base = ascii.slice(0, 32);
  return base || `opt_${index + 1}`;
}

function invalidateCustomFieldQueries(): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
}

interface DraftOptionRow {
  key: string;
  label: string;
  colorToken: ProjectCustomFieldOptionColor;
}

function OptionsEditor({
  options,
  onChange,
  disabled,
}: {
  options: readonly DraftOptionRow[];
  onChange: (next: DraftOptionRow[]) => void;
  disabled?: boolean | undefined;
}) {
  const t = useTranslations('projects');
  const [newLabel, setNewLabel] = useState('');
  const [newColor, setNewColor] = useState<ProjectCustomFieldOptionColor>('primary');

  const addOption = () => {
    const trimmed = newLabel.trim();
    if (!trimmed || options.length >= PROJECT_CUSTOM_FIELD_OPTIONS_MAX) return;
    const base = optionKeyFromLabel(trimmed, options.length);
    const existingKeys = new Set(options.map((o) => o.key));
    let key = base;
    let n = 2;
    while (existingKeys.has(key)) {
      key = `${base.slice(0, 34)}_${n}`;
      n += 1;
    }
    onChange([...options, { key, label: trimmed.slice(0, PROJECT_CUSTOM_FIELD_OPTION_LABEL_MAX), colorToken: newColor }]);
    setNewLabel('');
  };

  return (
    <div className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5">
      <p className="text-xs font-medium text-foreground">{t('customFields.optionsHeading')}</p>
      {options.length > 0 && (
        <ul className="space-y-1.5">
          {options.map((opt, idx) => (
            <li key={opt.key} className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className={`size-2.5 shrink-0 rounded-full ${PROJECT_LABEL_SWATCH[opt.colorToken]}`} aria-hidden="true" />
                <span className="truncate text-xs text-foreground">{opt.label}</span>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={disabled}
                aria-label={t('customFields.removeOptionAria', { label: opt.label })}
                onClick={() => onChange(options.filter((_, i) => i !== idx))}
                className="min-h-11 px-2 text-xs text-destructive md:min-h-7"
              >
                {t('softwareMeta.labelCancelBtn')}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="text"
          maxLength={PROJECT_CUSTOM_FIELD_OPTION_LABEL_MAX}
          disabled={disabled || options.length >= PROJECT_CUSTOM_FIELD_OPTIONS_MAX}
          placeholder={t('customFields.optionLabelPlaceholder')}
          value={newLabel}
          onChange={(e) => setNewLabel(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              if (isImeComposing(e)) return;
              e.preventDefault();
              addOption();
            }
          }}
          data-testid="custom-field-option-input"
          className="min-w-36 flex-1"
        />
        <NativeSelect
          aria-label={t('softwareMeta.labelColorLabel')}
          disabled={disabled}
          value={newColor}
          onChange={(e) => setNewColor(e.target.value as ProjectCustomFieldOptionColor)}
          className="w-32 max-md:[&>select]:min-h-11"
        >
          {PROJECT_CUSTOM_FIELD_OPTION_COLORS.map((token) => (
            <NativeSelectOption key={token} value={token}>
              {t(`softwareMeta.labelColorNames.${token}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled || !newLabel.trim() || options.length >= PROJECT_CUSTOM_FIELD_OPTIONS_MAX}
          onClick={addOption}
          data-testid="custom-field-add-option-btn"
          className="min-h-11 md:min-h-9"
        >
          {t('customFields.addOptionBtn')}
        </Button>
      </div>
    </div>
  );
}

export function ProjectCustomFieldsDialog({
  open,
  onOpenChange,
  projectId,
  canManage,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  canManage: boolean;
}) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const { locale } = useLocaleSetting();
  const formId = useId();
  const [showArchived, setShowArchived] = useState(false);

  const listQuery = useQuery({
    ...orpc.projects.customFields.list.queryOptions({
      input: { projectId, includeArchived: true },
    }),
    enabled: open,
  });

  const allFields = listQuery.data?.fields ?? [];
  const activeFields = allFields.filter((f) => f.archivedAt === null);
  const archivedFields = allFields.filter((f) => f.archivedAt !== null);
  const activeCount = activeFields.length;
  const atLimit = activeCount >= PROJECT_CUSTOM_FIELDS_MAX;

  const [name, setName] = useState('');
  const [fieldType, setFieldType] = useState<ProjectCustomFieldType>('text');
  const [options, setOptions] = useState<DraftOptionRow[]>([]);
  const [showOnCard, setShowOnCard] = useState(false);
  const [showInPortal, setShowInPortal] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editOptions, setEditOptions] = useState<DraftOptionRow[]>([]);
  const [editShowOnCard, setEditShowOnCard] = useState(false);
  const [editShowInPortal, setEditShowInPortal] = useState(false);
  const [archiveTarget, setArchiveTarget] = useState<ProjectCustomField | null>(null);
  const [installingPackId, setInstallingPackId] = useState<string | null>(null);
  const [vySchemaResult, setVySchemaResult] = useState<ProjectCustomFieldsSuggestSchemaResult | null>(null);
  const [selectedVyKeys, setSelectedVyKeys] = useState<string[]>([]);
  const [applyingVySchema, setApplyingVySchema] = useState(false);

  const isChoice = fieldType === 'select' || fieldType === 'multi_select';

  const createField = useMutation(
    orpc.projects.customFields.create.mutationOptions({
      onSuccess: () => {
        setName('');
        setOptions([]);
        setShowOnCard(false);
        setShowInPortal(false);
        setFormError(null);
        void invalidateCustomFieldQueries();
      },
    }),
  );

  const updateField = useMutation(
    orpc.projects.customFields.update.mutationOptions({
      onSuccess: () => {
        setEditingId(null);
        void invalidateCustomFieldQueries();
      },
    }),
  );

  const archiveField = useMutation(
    orpc.projects.customFields.archive.mutationOptions({
      onSuccess: () => {
        setArchiveTarget(null);
        void invalidateCustomFieldQueries();
      },
    }),
  );

  const reorderFields = useMutation(
    orpc.projects.customFields.reorder.mutationOptions({
      onSuccess: () => {
        void invalidateCustomFieldQueries();
      },
    }),
  );

  const suggestSchema = useMutation(
    orpc.projects.customFields.suggestSchema.mutationOptions({
      onSuccess: (data) => {
        setVySchemaResult(data);
        setSelectedVyKeys(data.suggestions.map((s) => s.key));
      },
    }),
  );

  const handleApplyVySchema = async () => {
    if (!canManage || !vySchemaResult || applyingVySchema || createField.isPending) return;
    const picked = vySchemaResult.suggestions.filter((s) => selectedVyKeys.includes(s.key));
    if (picked.length === 0) return;
    setFormError(null);
    setApplyingVySchema(true);
    let createdCount = 0;
    try {
      for (const item of picked) {
        const isItemChoice = item.fieldType === 'select' || item.fieldType === 'multi_select';
        await createField.mutateAsync({
          projectId,
          key: item.key,
          name: item.name,
          fieldType: item.fieldType,
          ...(isItemChoice && item.options ? { options: [...item.options] } : {}),
          showOnCard: item.showOnCard,
          showInPortal: item.showInPortal,
          idempotencyKey: crypto.randomUUID(),
        });
        createdCount += 1;
      }
      if (createdCount > 0) {
        toast(t('customFields.vySchema.appliedToast', { count: String(createdCount) }));
        setVySchemaResult(null);
        setSelectedVyKeys([]);
      }
    } catch {
      // Mutation error is surfaced via createField.error.
    } finally {
      setApplyingVySchema(false);
      await invalidateCustomFieldQueries();
    }
  };

  const handleInstallPack = async (pack: ProjectCustomFieldPack) => {
    if (!canManage || installingPackId !== null || createField.isPending) return;
    const plan = planFieldPackInstall(pack, activeFields);
    if (plan.toCreate.length === 0) return;
    setFormError(null);
    setInstallingPackId(pack.id);
    let createdCount = 0;
    try {
      for (const item of plan.toCreate) {
        const isItemChoice = item.fieldType === 'select' || item.fieldType === 'multi_select';
        await createField.mutateAsync({
          projectId,
          key: item.key,
          name: item.name,
          fieldType: item.fieldType,
          ...(isItemChoice && item.options ? { options: [...item.options] } : {}),
          showOnCard: item.showOnCard,
          showInPortal: item.showInPortal,
          idempotencyKey: crypto.randomUUID(),
        });
        createdCount += 1;
      }
      if (createdCount > 0) {
        toast(t('customFields.packs.appliedToast', { count: String(createdCount) }));
      }
    } catch {
      // Mutation error is surfaced via createField.error.
    } finally {
      setInstallingPackId(null);
      await invalidateCustomFieldQueries();
    }
  };

  const handleReorder = (index: number, direction: 'up' | 'down') => {
    if (!canManage || reorderFields.isPending) return;
    const nextIds = reorderCustomFieldIds(
      activeFields.map((f) => f.id),
      index,
      direction,
    );
    if (!nextIds) return;
    reorderFields.mutate({
      projectId,
      fieldIds: nextIds,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const startEdit = (field: ProjectCustomField) => {
    setEditingId(field.id);
    setEditName(field.name);
    setEditOptions((field.options ?? []).map((o) => ({ key: o.key, label: o.label, colorToken: o.colorToken })));
    setEditShowOnCard(field.showOnCard);
    setEditShowInPortal(field.showInPortal);
  };

  const handleCreate = (e: FormEvent) => {
    e.preventDefault();
    if (!canManage || atLimit || createField.isPending) return;
    const trimmed = name.trim();
    if (!trimmed) return;
    if (isChoice && options.length === 0) {
      setFormError(t('customFields.optionsRequiredError'));
      return;
    }
    setFormError(null);
    createField.mutate({
      projectId,
      name: trimmed,
      fieldType,
      ...(isChoice ? { options } : {}),
      showOnCard,
      showInPortal,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleSaveEdit = (field: ProjectCustomField) => {
    const trimmed = editName.trim();
    if (!trimmed) return;
    const choiceField = field.fieldType === 'select' || field.fieldType === 'multi_select';
    if (choiceField && editOptions.length === 0) {
      setFormError(t('customFields.optionsRequiredError'));
      return;
    }
    setFormError(null);
    updateField.mutate({
      projectId,
      fieldId: field.id,
      name: trimmed,
      ...(choiceField ? { options: editOptions } : {}),
      showOnCard: editShowOnCard,
      showInPortal: editShowInPortal,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          closeLabel={tc('close')}
          className="max-h-[90vh] overflow-y-auto sm:max-w-xl"
          data-testid="project-custom-fields-dialog"
        >
          <DialogHeader>
            <DialogTitle className="flex items-center justify-between gap-2">
              <span>{t('customFields.dialogTitle')}</span>
              <Badge variant="outline" className="tabular-nums" data-testid="custom-fields-cap-badge">
                {t('customFields.capBadge', { count: String(activeCount), max: String(PROJECT_CUSTOM_FIELDS_MAX) })}
              </Badge>
            </DialogTitle>
            <DialogDescription>{t('customFields.dialogDesc')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            {formError && <ErrorText>{formError}</ErrorText>}
            {(createField.error ?? updateField.error ?? archiveField.error ?? reorderFields.error ?? suggestSchema.error ?? listQuery.error) && (
              <ErrorText>
                {errorMessage(
                  createField.error ?? updateField.error ?? archiveField.error ?? reorderFields.error ?? suggestSchema.error ?? listQuery.error,
                )}
              </ErrorText>
            )}

            {canManage && (
              <section
                className="space-y-2.5 rounded-lg border border-border bg-muted/15 p-3"
                data-testid="custom-fields-vy-schema-section"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <p className="text-xs font-semibold text-foreground">{t('customFields.vySchema.heading')}</p>
                    <Badge variant="outline" className="text-xs">
                      {t('customFields.vySchema.proposalBadge')}
                    </Badge>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={atLimit || suggestSchema.isPending || applyingVySchema}
                    loading={suggestSchema.isPending}
                    onClick={() =>
                      suggestSchema.mutate({
                        projectId,
                        locale: locale === 'en' ? 'en' : 'vi',
                      })
                    }
                    data-testid="custom-fields-vy-suggest-btn"
                    className="min-h-11 text-xs md:min-h-8"
                  >
                    {suggestSchema.isPending ? t('customFields.vySchema.askingBtn') : t('customFields.vySchema.askBtn')}
                  </Button>
                </div>

                {vySchemaResult && (
                  <div className="space-y-2.5" data-testid="custom-fields-vy-schema-results">
                    {vySchemaResult.mode === 'deterministic' && (
                      <p className="text-xs text-muted-foreground" data-testid="custom-fields-vy-schema-deterministic">
                        {vySchemaResult.reason ?? t('customFields.vySchema.deterministicNotice')}
                      </p>
                    )}
                    {vySchemaResult.suggestions.length === 0 ? (
                      <p className="text-xs text-muted-foreground">{t('customFields.vySchema.empty')}</p>
                    ) : (
                      <>
                        <ul className="space-y-1.5">
                          {vySchemaResult.suggestions.map((item: ProjectCustomFieldAiSchemaSuggestion) => {
                            const checked = selectedVyKeys.includes(item.key);
                            return (
                              <li
                                key={item.key}
                                className="rounded-md border border-border bg-card p-2.5"
                                data-testid={`custom-fields-vy-suggestion-${item.key}`}
                              >
                                <label className="flex min-h-11 cursor-pointer items-start gap-2.5 md:min-h-0">
                                  <Checkbox
                                    checked={checked}
                                    disabled={applyingVySchema}
                                    onCheckedChange={(next) => {
                                      setSelectedVyKeys((prev) =>
                                        next === true
                                          ? [...new Set([...prev, item.key])]
                                          : prev.filter((k) => k !== item.key),
                                      );
                                    }}
                                    className="mt-0.5"
                                  />
                                  <div className="min-w-0 flex-1 space-y-1">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <span className="text-xs font-medium text-foreground">{item.name}</span>
                                      <Badge variant="outline" className="text-xs">
                                        {t(`customFields.types.${item.fieldType}`)}
                                      </Badge>
                                      {item.showInPortal && (
                                        <Badge variant="outline" className="text-xs">
                                          {t('customFields.portalBadge')}
                                        </Badge>
                                      )}
                                    </div>
                                    <p className="text-xs text-muted-foreground">{item.reason}</p>
                                    {item.options && item.options.length > 0 && (
                                      <div className="flex flex-wrap gap-1 pt-0.5">
                                        {item.options.map((opt) => (
                                          <Badge key={opt.key} variant="outline" className="text-xs">
                                            {opt.label}
                                          </Badge>
                                        ))}
                                      </div>
                                    )}
                                  </div>
                                </label>
                              </li>
                            );
                          })}
                        </ul>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            type="button"
                            size="sm"
                            disabled={selectedVyKeys.length === 0 || applyingVySchema || createField.isPending}
                            loading={applyingVySchema}
                            onClick={() => void handleApplyVySchema()}
                            data-testid="custom-fields-vy-apply-btn"
                            className="min-h-11 text-xs md:min-h-8"
                          >
                            {applyingVySchema
                              ? t('customFields.vySchema.applyingBtn')
                              : t('customFields.vySchema.applySelectedBtn', { count: String(selectedVyKeys.length) })}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={applyingVySchema}
                            onClick={() => {
                              setVySchemaResult(null);
                              setSelectedVyKeys([]);
                            }}
                            className="min-h-11 text-xs md:min-h-8"
                          >
                            {t('customFields.vySchema.dismissBtn')}
                          </Button>
                        </div>
                      </>
                    )}
                  </div>
                )}
              </section>
            )}

            {canManage && (
              <section
                className="space-y-2 rounded-lg border border-border bg-muted/15 p-3"
                data-testid="custom-field-packs-picker"
              >
                <div className="space-y-0.5">
                  <p className="text-xs font-semibold text-foreground">{t('customFields.packs.heading')}</p>
                  <p className="text-xs text-muted-foreground">{t('customFields.packs.hint')}</p>
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  {VN_SME_FIELD_PACKS.map((pack) => {
                    const plan = planFieldPackInstall(pack, activeFields);
                    const isInstalling = installingPackId === pack.id;
                    const disabled =
                      installingPackId !== null || createField.isPending || plan.toCreate.length === 0;
                    const buttonLabel =
                      plan.missingCount === 0
                        ? t('customFields.packs.alreadyInstalled')
                        : plan.toCreate.length === 0
                          ? t('customFields.packs.capReachedBtn')
                          : t('customFields.packs.addCountBtn', { count: String(plan.toCreate.length) });
                    return (
                      <div
                        key={pack.id}
                        className="flex flex-col justify-between gap-2 rounded-md border border-border bg-card p-2.5"
                        data-testid={`custom-field-pack-${pack.id}`}
                      >
                        <div className="space-y-0.5">
                          <p className="text-xs font-medium text-foreground">
                            {t(`customFields.packs.${pack.id}.name`)}
                          </p>
                          <p className="text-xs leading-snug text-muted-foreground">
                            {t(`customFields.packs.${pack.id}.desc`)}
                          </p>
                        </div>
                        <Button
                          type="button"
                          variant={plan.toCreate.length > 0 ? 'outline' : 'ghost'}
                          size="sm"
                          disabled={disabled}
                          loading={isInstalling}
                          onClick={() => void handleInstallPack(pack)}
                          data-testid={`custom-field-pack-apply-${pack.id}`}
                          className="min-h-11 w-full justify-center text-xs md:min-h-8"
                        >
                          {buttonLabel}
                        </Button>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {canManage && (
              <form id={formId} onSubmit={handleCreate} className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
                {atLimit && (
                  <Alert data-testid="custom-fields-cap-alert">
                    <AlertDescription className="text-xs">{t('customFields.capHint')}</AlertDescription>
                  </Alert>
                )}
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor={`${formId}-name`}>{t('customFields.nameLabel')}</Label>
                    <Input
                      id={`${formId}-name`}
                      maxLength={PROJECT_CUSTOM_FIELD_NAME_MAX}
                      disabled={atLimit || createField.isPending}
                      placeholder={t('customFields.namePlaceholder')}
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      data-testid="custom-field-create-name"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${formId}-type`}>{t('customFields.typeLabel')}</Label>
                    <NativeSelect
                      id={`${formId}-type`}
                      disabled={atLimit || createField.isPending}
                      value={fieldType}
                      onChange={(e) => {
                        setFieldType(e.target.value as ProjectCustomFieldType);
                        setFormError(null);
                      }}
                      data-testid="custom-field-create-type"
                      className="w-full max-md:[&>select]:min-h-11"
                    >
                      {PROJECT_CUSTOM_FIELD_TYPES.map((ft) => (
                        <NativeSelectOption key={ft} value={ft}>
                          {t(`customFields.types.${ft}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                </div>

                {isChoice && (
                  <OptionsEditor
                    options={options}
                    onChange={setOptions}
                    disabled={atLimit || createField.isPending}
                  />
                )}

                <div className="flex flex-wrap items-center gap-4">
                  <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground md:min-h-8">
                    <Checkbox
                      checked={showOnCard}
                      disabled={atLimit || createField.isPending}
                      onCheckedChange={(checked) => setShowOnCard(checked === true)}
                      data-testid="custom-field-create-show-on-card"
                    />
                    <span>{t('customFields.showOnCard')}</span>
                  </label>
                  <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground md:min-h-8">
                    <Checkbox
                      checked={showInPortal}
                      disabled={atLimit || createField.isPending}
                      onCheckedChange={(checked) => setShowInPortal(checked === true)}
                      data-testid="custom-field-create-show-in-portal"
                    />
                    <span>{t('customFields.showInPortal')}</span>
                  </label>
                </div>

                <Button
                  type="submit"
                  size="sm"
                  disabled={atLimit || !name.trim() || createField.isPending}
                  data-testid="custom-field-create-submit"
                  className="min-h-11 md:min-h-9"
                >
                  {t('customFields.createBtn')}
                </Button>
              </form>
            )}

            {activeFields.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t('customFields.empty')}</p>
            ) : (
              <ul className="divide-y divide-border rounded-lg border border-border bg-card">
                {activeFields.map((field, idx) => {
                  const editing = editingId === field.id;
                  const choiceField = field.fieldType === 'select' || field.fieldType === 'multi_select';
                  return (
                    <li
                      key={field.id}
                      data-testid={`custom-field-row-${field.id}`}
                      className="space-y-2 p-3"
                    >
                      {editing ? (
                        <div className="space-y-2.5">
                          <div className="space-y-1.5">
                            <Label htmlFor={`cf-edit-name-${field.id}`}>{t('customFields.nameLabel')}</Label>
                            <Input
                              id={`cf-edit-name-${field.id}`}
                              maxLength={PROJECT_CUSTOM_FIELD_NAME_MAX}
                              value={editName}
                              onChange={(e) => setEditName(e.target.value)}
                              data-testid={`custom-field-edit-name-${field.id}`}
                            />
                          </div>
                          {choiceField && (
                            <OptionsEditor
                              options={editOptions}
                              onChange={setEditOptions}
                              disabled={updateField.isPending}
                            />
                          )}
                          <div className="flex flex-wrap gap-4">
                            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs md:min-h-8">
                              <Checkbox
                                checked={editShowOnCard}
                                onCheckedChange={(c) => setEditShowOnCard(c === true)}
                              />
                              <span>{t('customFields.showOnCard')}</span>
                            </label>
                            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs md:min-h-8">
                              <Checkbox
                                checked={editShowInPortal}
                                onCheckedChange={(c) => setEditShowInPortal(c === true)}
                              />
                              <span>{t('customFields.showInPortal')}</span>
                            </label>
                          </div>
                          <div className="flex flex-wrap gap-2">
                            <Button
                              type="button"
                              size="sm"
                              disabled={!editName.trim() || updateField.isPending}
                              onClick={() => handleSaveEdit(field)}
                              className="min-h-11 md:min-h-8"
                            >
                              {t('customFields.saveBtn')}
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => setEditingId(null)}
                              className="min-h-11 md:min-h-8"
                            >
                              {t('customFields.cancelBtn')}
                            </Button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="break-words text-sm font-medium text-foreground">{field.name}</span>
                              <Badge variant="outline" className="text-xs">
                                {t(`customFields.types.${field.fieldType}`)}
                              </Badge>
                              {field.showOnCard && (
                                <Badge variant="secondary" className="text-xs">
                                  {t('customFields.cardBadge')}
                                </Badge>
                              )}
                              {field.showInPortal && (
                                <Badge variant="brand" className="text-xs">
                                  {t('customFields.portalBadge')}
                                </Badge>
                              )}
                            </div>
                            {canManage && (
                              <div className="flex flex-wrap items-center gap-4 pt-1">
                                <label className="flex min-h-11 cursor-pointer items-center gap-1.5 text-xs text-muted-foreground md:min-h-7">
                                  <Checkbox
                                    checked={field.showOnCard}
                                    disabled={updateField.isPending}
                                    data-testid={`custom-field-toggle-card-${field.id}`}
                                    onCheckedChange={(checked) =>
                                      updateField.mutate({
                                        projectId,
                                        fieldId: field.id,
                                        showOnCard: checked === true,
                                        idempotencyKey: crypto.randomUUID(),
                                      })
                                    }
                                  />
                                  <span>{t('customFields.showOnCard')}</span>
                                </label>
                                <label className="flex min-h-11 cursor-pointer items-center gap-1.5 text-xs text-muted-foreground md:min-h-7">
                                  <Checkbox
                                    checked={field.showInPortal}
                                    disabled={updateField.isPending}
                                    data-testid={`custom-field-toggle-portal-${field.id}`}
                                    onCheckedChange={(checked) =>
                                      updateField.mutate({
                                        projectId,
                                        fieldId: field.id,
                                        showInPortal: checked === true,
                                        idempotencyKey: crypto.randomUUID(),
                                      })
                                    }
                                  />
                                  <span>{t('customFields.showInPortal')}</span>
                                </label>
                              </div>
                            )}
                          </div>
                          {canManage && (
                            <div className="flex flex-wrap items-center gap-1">
                              {activeFields.length > 1 && (
                                <>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-sm"
                                    disabled={idx === 0 || reorderFields.isPending}
                                    aria-label={t('customFields.moveUpAria', { name: field.name })}
                                    onClick={() => handleReorder(idx, 'up')}
                                    data-testid={`custom-field-move-up-${field.id}`}
                                    className="min-h-11 min-w-11 md:min-h-8 md:min-w-8"
                                  >
                                    <ProjectIcon name="arrowUp" className="size-3.5" />
                                  </Button>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-sm"
                                    disabled={idx === activeFields.length - 1 || reorderFields.isPending}
                                    aria-label={t('customFields.moveDownAria', { name: field.name })}
                                    onClick={() => handleReorder(idx, 'down')}
                                    data-testid={`custom-field-move-down-${field.id}`}
                                    className="min-h-11 min-w-11 md:min-h-8 md:min-w-8"
                                  >
                                    <ProjectIcon name="arrowDown" className="size-3.5" />
                                  </Button>
                                </>
                              )}
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => startEdit(field)}
                                data-testid={`custom-field-edit-${field.id}`}
                                className="min-h-11 md:min-h-8"
                              >
                                {t('customFields.editBtn')}
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => setArchiveTarget(field)}
                                data-testid={`custom-field-archive-${field.id}`}
                                className="min-h-11 text-destructive hover:text-destructive md:min-h-8"
                              >
                                {t('customFields.archiveBtn')}
                              </Button>
                            </div>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            {archivedFields.length > 0 && (
              <div className="space-y-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setShowArchived((v) => !v)}
                  data-testid="custom-fields-show-archived"
                  className="min-h-11 px-2 text-xs text-muted-foreground md:min-h-8"
                >
                  {t('customFields.showArchivedToggle', { count: String(archivedFields.length) })}
                </Button>
                {showArchived && (
                  <ul className="divide-y divide-border rounded-lg border border-border bg-muted/20">
                    {archivedFields.map((field) => (
                      <li key={field.id} className="flex items-center justify-between gap-2 p-2.5">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="truncate text-xs font-medium text-muted-foreground">{field.name}</span>
                          <Badge variant="outline" className="text-xs">
                            {t('customFields.archivedBadge')}
                          </Badge>
                        </div>
                        {canManage && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={atLimit || updateField.isPending}
                            onClick={() =>
                              updateField.mutate({
                                projectId,
                                fieldId: field.id,
                                unarchive: true,
                                idempotencyKey: crypto.randomUUID(),
                              })
                            }
                            data-testid={`custom-field-restore-${field.id}`}
                            className="min-h-11 md:min-h-8"
                          >
                            {t('customFields.restoreBtn')}
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>

          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" className="min-h-11 md:min-h-9" />}>
              {tc('close')}
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {archiveTarget && (
        <ConfirmDialog
          open
          onOpenChange={(next) => {
            if (!next) setArchiveTarget(null);
          }}
          title={t('customFields.archiveConfirmTitle', { name: archiveTarget.name })}
          description={t('customFields.archiveConfirmDesc')}
          confirm={t('customFields.archiveBtn')}
          onConfirm={() =>
            archiveField.mutate({
              projectId,
              fieldId: archiveTarget.id,
              idempotencyKey: crypto.randomUUID(),
            })
          }
        />
      )}
    </>
  );
}

export function ProjectCustomFieldTypedControl({
  idPrefix,
  field,
  draft,
  onChange,
  disabled = false,
  errorKind = null,
}: {
  idPrefix: string;
  field: ProjectCustomField;
  draft: CustomFieldInputDraft;
  onChange: (next: CustomFieldInputDraft) => void;
  disabled?: boolean | undefined;
  errorKind?: 'url' | 'money' | null | undefined;
}) {
  const t = useTranslations('projects');
  const inputId = `${idPrefix}-cf-${field.id}`;

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={inputId}>{field.name}</Label>
        {field.showInPortal && (
          <Badge variant="outline" className="text-xs">
            {t('customFields.portalBadge')}
          </Badge>
        )}
      </div>

      {field.fieldType === 'text' && (
        <Input
          id={inputId}
          type="text"
          maxLength={PROJECT_CUSTOM_FIELD_TEXT_MAX}
          disabled={disabled}
          value={draft.textValue}
          onChange={(e) => onChange({ ...draft, textValue: e.target.value })}
          data-testid={`custom-field-input-${field.id}`}
          className="max-md:min-h-11"
        />
      )}

      {field.fieldType === 'url' && (
        <>
          <Input
            id={inputId}
            type="url"
            maxLength={PROJECT_CUSTOM_FIELD_TEXT_MAX}
            disabled={disabled}
            placeholder="https://..."
            aria-invalid={errorKind === 'url' || undefined}
            value={draft.textValue}
            onChange={(e) => onChange({ ...draft, textValue: e.target.value })}
            data-testid={`custom-field-input-${field.id}`}
            className="max-md:min-h-11"
          />
          {errorKind === 'url' && <ErrorText>{t('customFields.urlInvalid')}</ErrorText>}
        </>
      )}

      {field.fieldType === 'number' && (
        <>
          <Input
            id={inputId}
            type="text"
            inputMode="decimal"
            disabled={disabled}
            placeholder="0"
            aria-invalid={errorKind === 'money' || undefined}
            value={draft.numericValue}
            onChange={(e) => onChange({ ...draft, numericValue: e.target.value })}
            data-testid={`custom-field-input-${field.id}`}
            className="max-md:min-h-11"
          />
          {errorKind === 'money' && <ErrorText>{t('customFields.moneyInvalid')}</ErrorText>}
        </>
      )}

      {field.fieldType === 'money' && (
        <>
          <div className="flex flex-wrap gap-2">
            <Input
              id={inputId}
              type="text"
              inputMode="decimal"
              disabled={disabled}
              placeholder="0"
              aria-invalid={errorKind === 'money' || undefined}
              value={draft.numericValue}
              onChange={(e) => onChange({ ...draft, numericValue: e.target.value })}
              data-testid={`custom-field-input-${field.id}`}
              className="min-w-32 flex-1 tabular-nums max-md:min-h-11"
            />
            <NativeSelect
              aria-label={t('customFields.currencyLabel')}
              disabled={disabled}
              value={draft.currencyCode}
              onChange={(e) => onChange({ ...draft, currencyCode: e.target.value })}
              data-testid={`custom-field-currency-${field.id}`}
              className="w-24 max-md:[&>select]:min-h-11"
            >
              {CUSTOM_FIELD_CURRENCIES.map((code) => (
                <NativeSelectOption key={code} value={code}>
                  {code}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          {errorKind === 'money' && <ErrorText>{t('customFields.moneyInvalid')}</ErrorText>}
        </>
      )}

      {field.fieldType === 'date' && (
        <DateInput
          id={inputId}
          aria-label={field.name}
          disabled={disabled}
          value={draft.dateValue}
          onChange={(nextDate) => onChange({ ...draft, dateValue: nextDate })}
        />
      )}

      {field.fieldType === 'checkbox' && (
        <div className="flex items-center gap-3">
          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground md:min-h-8">
            <Checkbox
              id={inputId}
              checked={draft.boolValue === true}
              disabled={disabled}
              onCheckedChange={(checked) => onChange({ ...draft, boolValue: checked === true })}
              data-testid={`custom-field-input-${field.id}`}
            />
            <span>{draft.boolValue === true ? t('customFields.boolTrue') : t('customFields.boolFalse')}</span>
          </label>
          {draft.boolValue !== null && !disabled && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => onChange({ ...draft, boolValue: null })}
              className="min-h-11 px-2 text-xs text-muted-foreground md:min-h-7"
            >
              {t('customFields.boolClear')}
            </Button>
          )}
        </div>
      )}

      {field.fieldType === 'select' && (
        <NativeSelect
          id={inputId}
          disabled={disabled}
          value={draft.optionKeys[0] ?? ''}
          onChange={(e) => onChange({ ...draft, optionKeys: e.target.value ? [e.target.value] : [] })}
          data-testid={`custom-field-input-${field.id}`}
          className="w-full max-md:[&>select]:min-h-11"
        >
          <NativeSelectOption value="">{t('customFields.emptyValue')}</NativeSelectOption>
          {(field.options ?? []).map((opt) => (
            <NativeSelectOption key={opt.key} value={opt.key}>
              {opt.label}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      )}

      {field.fieldType === 'multi_select' && (
        <div className="flex flex-wrap gap-1.5" data-testid={`custom-field-input-${field.id}`}>
          {(field.options ?? []).map((opt) => {
            const selected = draft.optionKeys.includes(opt.key);
            return (
              <button
                key={opt.key}
                type="button"
                role="checkbox"
                aria-checked={selected}
                disabled={disabled}
                onClick={() =>
                  onChange({
                    ...draft,
                    optionKeys: selected
                      ? draft.optionKeys.filter((k) => k !== opt.key)
                      : [...draft.optionKeys, opt.key],
                  })
                }
                className={`inline-flex min-h-11 items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7 ${
                  selected ? PROJECT_LABEL_TONE[opt.colorToken] : 'border-border bg-card text-muted-foreground hover:bg-muted'
                }`}
              >
                <span className={`size-2 rounded-full ${PROJECT_LABEL_SWATCH[opt.colorToken]}`} aria-hidden="true" />
                <span>{opt.label}</span>
              </button>
            );
          })}
          {draft.optionKeys
            .filter((k) => !(field.options ?? []).some((opt) => opt.key === k))
            .map((staleKey) => (
              <button
                key={staleKey}
                type="button"
                role="checkbox"
                aria-checked
                disabled={disabled}
                onClick={() =>
                  onChange({
                    ...draft,
                    optionKeys: draft.optionKeys.filter((k) => k !== staleKey),
                  })
                }
                className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-destructive/40 bg-destructive/10 px-2.5 text-xs text-destructive transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7"
              >
                <span>{`${staleKey} ×`}</span>
              </button>
            ))}
        </div>
      )}
    </div>
  );
}

/** Card pills for active custom fields configured with showOnCard = true. */
export function ProjectCustomFieldCardPills({
  values,
  customFields,
  formatDate,
}: {
  values: readonly ProjectTaskCustomFieldValue[];
  customFields?: readonly ProjectCustomField[] | undefined;
  formatDate?: ((iso: string) => string) | undefined;
}) {
  const t = useTranslations('projects');
  const visibleValues = values.filter((v) => v.showOnCard);
  if (visibleValues.length === 0) return null;

  const fieldById = new Map((customFields ?? []).map((f) => [f.id, f]));

  return (
    <>
      {visibleValues.map((val) => {
        const formatted = formatCustomFieldValueText(
          val,
          fieldById.get(val.fieldId),
          { boolTrue: t('customFields.boolTrue'), boolFalse: t('customFields.boolFalse') },
          formatDate,
        );
        if (!formatted) return null;
        if (formatted.url) {
          return (
            <a
              key={val.fieldId}
              href={formatted.url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              className="inline-flex min-h-11 items-center rounded focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6"
              data-testid={`task-custom-field-pill-${val.fieldId}`}
            >
              <Badge variant="outline" className="h-5 gap-1 px-1.5 text-xs text-link">
                <ProjectIcon name="link" className="size-3" />
                <span className="max-w-36 truncate">{`${val.name}: ${formatted.text}`}</span>
              </Badge>
            </a>
          );
        }
        const firstOption = formatted.options?.[0];
        return (
          <Badge
            key={val.fieldId}
            variant="outline"
            className={`h-5 gap-1 px-1.5 text-xs tabular-nums ${
              firstOption ? PROJECT_LABEL_TONE[firstOption.colorToken] : ''
            }`}
            data-testid={`task-custom-field-pill-${val.fieldId}`}
          >
            {firstOption && (
              <span className={`size-1.5 shrink-0 rounded-full ${PROJECT_LABEL_SWATCH[firstOption.colorToken]}`} aria-hidden="true" />
            )}
            <span className="max-w-40 truncate">{`${val.name}: ${formatted.text}`}</span>
          </Badge>
        );
      })}
    </>
  );
}

/** Toolbar popover to manage custom field filters synced with board query and Saved Views. */
export function ProjectCustomFieldsFilterPopover({
  fields,
  value,
  onChange,
}: {
  fields: readonly ProjectCustomField[];
  value: readonly ProjectCustomFieldFilter[];
  onChange: (next: ProjectCustomFieldFilter[]) => void;
}) {
  const t = useTranslations('projects');
  const [selectedFieldId, setSelectedFieldId] = useState(fields[0]?.id ?? '');
  const activeField = fields.find((f) => f.id === selectedFieldId) ?? fields[0];
  const [op, setOp] = useState<ProjectCustomFieldFilterOp>(() =>
    activeField ? defaultFilterOpForFieldType(activeField.fieldType) : 'contains',
  );
  const [textVal, setTextVal] = useState('');
  const [boolVal, setBoolVal] = useState<boolean>(true);
  const [optionKeys, setOptionKeys] = useState<string[]>([]);
  const [filterError, setFilterError] = useState<string | null>(null);

  useEffect(() => {
    if ((selectedFieldId !== '' || fields.length > 0) && !fields.some((f) => f.id === selectedFieldId)) {
      const fallback = fields[0];
      setSelectedFieldId(fallback?.id ?? '');
      setOp(fallback ? defaultFilterOpForFieldType(fallback.fieldType) : 'contains');
      setTextVal('');
      setOptionKeys([]);
      setFilterError(null);
    }
  }, [selectedFieldId, fields]);

  if (fields.length === 0) return null;

  const ops = activeField ? filterOpsForFieldType(activeField.fieldType) : [];
  const valueless = op === 'is_empty' || op === 'is_not_empty';
  const fieldById = new Map(fields.map((f) => [f.id, f]));

  const addFilter = () => {
    if (!activeField || value.length >= PROJECT_CUSTOM_FIELD_FILTER_MAX) return;
    let nextCondition: ProjectCustomFieldFilter;
    if (valueless) {
      nextCondition = { fieldId: activeField.id, op };
    } else if (activeField.fieldType === 'checkbox') {
      nextCondition = { fieldId: activeField.id, op: 'eq', value: boolVal };
    } else if (activeField.fieldType === 'select' || activeField.fieldType === 'multi_select') {
      if (optionKeys.length === 0) {
        setFilterError(t('customFields.optionsRequiredError'));
        return;
      }
      nextCondition = { fieldId: activeField.id, op: 'in', value: optionKeys };
    } else if (activeField.fieldType === 'number' || activeField.fieldType === 'money') {
      const trimmed = textVal.trim();
      if (!PROJECT_CUSTOM_FIELD_DECIMAL_PATTERN.test(trimmed)) {
        setFilterError(t('customFields.moneyInvalid'));
        return;
      }
      nextCondition = { fieldId: activeField.id, op, value: toMoney(money(trimmed)) };
    } else if (activeField.fieldType === 'date') {
      const trimmed = textVal.trim();
      if (!isRealCustomFieldCalendarDate(trimmed)) {
        setFilterError(t('customFields.dateInvalid'));
        return;
      }
      nextCondition = { fieldId: activeField.id, op, value: trimmed };
    } else {
      const trimmed = textVal.trim();
      if (!trimmed) {
        setFilterError(t('customFields.filterValueRequired'));
        return;
      }
      nextCondition = { fieldId: activeField.id, op, value: trimmed };
    }
    setFilterError(null);
    const filtered = value.filter((existing) => !(existing.fieldId === nextCondition.fieldId && existing.op === nextCondition.op));
    onChange([...filtered, nextCondition]);
    setTextVal('');
    setOptionKeys([]);
  };

  return (
    <Popover>
      <PopoverTrigger
        data-testid="project-custom-fields-filter"
        render={<Button type="button" variant="outline" size="sm" className="min-h-11 md:min-h-8" />}
      >
        {value.length > 0
          ? t('customFields.filterSelectedButton', { count: String(value.length) })
          : t('customFields.filterButton')}
      </PopoverTrigger>
      <PopoverContent className="w-80 space-y-3" data-testid="project-custom-fields-filter-popover">
        <PopoverTitle className="text-xs">{t('customFields.filterTitle')}</PopoverTitle>

        {value.length > 0 && (
          <ul className="space-y-1">
            {value.map((cond, idx) => {
              const f = fieldById.get(cond.fieldId);
              const valLabel =
                cond.value === undefined
                  ? ''
                  : Array.isArray(cond.value)
                    ? cond.value.join(', ')
                    : typeof cond.value === 'boolean'
                      ? cond.value
                        ? t('customFields.boolTrue')
                        : t('customFields.boolFalse')
                      : cond.value;
              return (
                <li
                  key={`${cond.fieldId}-${cond.op}-${idx}`}
                  className="flex items-center justify-between gap-2 rounded border border-border bg-muted/30 px-2 py-1 text-xs"
                >
                  <span className="truncate">
                    {`${f?.name ?? cond.fieldId} · ${t(`customFields.filterOps.${cond.op}`)}${valLabel ? `: ${valLabel}` : ''}`}
                  </span>
                  <button
                    type="button"
                    aria-label={t('customFields.filterRemoveAria', { name: f?.name ?? cond.fieldId })}
                    onClick={() => onChange(value.filter((_, i) => i !== idx))}
                    className="grid min-h-11 min-w-11 shrink-0 place-items-center rounded text-muted-foreground hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6 md:min-w-6"
                  >
                    ×
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        <div className="space-y-2">
          <NativeSelect
            aria-label={t('customFields.filterFieldPlaceholder')}
            value={activeField?.id ?? ''}
            onChange={(e) => {
              const nextField = fields.find((f) => f.id === e.target.value);
              setSelectedFieldId(e.target.value);
              if (nextField) setOp(defaultFilterOpForFieldType(nextField.fieldType));
              setTextVal('');
              setOptionKeys([]);
              setFilterError(null);
            }}
            data-testid="custom-field-filter-field-select"
            className="w-full max-md:[&>select]:min-h-11"
          >
            {fields.map((f) => (
              <NativeSelectOption key={f.id} value={f.id}>
                {f.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>

          {activeField && (
            <>
              <NativeSelect
                aria-label={t('customFields.filterOpLabel')}
                value={op}
                onChange={(e) => {
                  setOp(e.target.value as ProjectCustomFieldFilterOp);
                  setFilterError(null);
                }}
                data-testid="custom-field-filter-op-select"
                className="w-full max-md:[&>select]:min-h-11"
              >
                {ops.map((candidate) => (
                  <NativeSelectOption key={candidate} value={candidate}>
                    {t(`customFields.filterOps.${candidate}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>

              {!valueless && (activeField.fieldType === 'text' || activeField.fieldType === 'url' || activeField.fieldType === 'number' || activeField.fieldType === 'money') && (
                <Input
                  type="text"
                  inputMode={activeField.fieldType === 'number' || activeField.fieldType === 'money' ? 'decimal' : 'text'}
                  value={textVal}
                  onChange={(e) => {
                    setTextVal(e.target.value);
                    setFilterError(null);
                  }}
                  data-testid="custom-field-filter-value-input"
                  className="max-md:min-h-11"
                />
              )}

              {!valueless && activeField.fieldType === 'date' && (
                <DateInput
                  aria-label={activeField.name}
                  value={textVal}
                  onChange={(nextDate) => {
                    setTextVal(nextDate);
                    setFilterError(null);
                  }}
                />
              )}

              {!valueless && activeField.fieldType === 'checkbox' && (
                <NativeSelect
                  value={boolVal ? 'true' : 'false'}
                  onChange={(e) => setBoolVal(e.target.value === 'true')}
                  data-testid="custom-field-filter-bool-select"
                  className="w-full max-md:[&>select]:min-h-11"
                >
                  <NativeSelectOption value="true">{t('customFields.boolTrue')}</NativeSelectOption>
                  <NativeSelectOption value="false">{t('customFields.boolFalse')}</NativeSelectOption>
                </NativeSelect>
              )}

              {!valueless && (activeField.fieldType === 'select' || activeField.fieldType === 'multi_select') && (
                <div className="space-y-1">
                  {(activeField.options ?? []).map((opt) => (
                    <label key={opt.key} className="flex min-h-11 cursor-pointer items-center gap-2 text-xs md:min-h-7">
                      <Checkbox
                        checked={optionKeys.includes(opt.key)}
                        onCheckedChange={(checked) =>
                          setOptionKeys((prev) =>
                            checked === true ? [...prev, opt.key] : prev.filter((k) => k !== opt.key),
                          )
                        }
                      />
                      <span className="truncate">{opt.label}</span>
                    </label>
                  ))}
                </div>
              )}
            </>
          )}

          {filterError && <ErrorText>{filterError}</ErrorText>}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <Button
              type="button"
              size="sm"
              onClick={addFilter}
              data-testid="custom-field-filter-apply"
              className="min-h-11 md:min-h-8"
            >
              {t('customFields.filterAddBtn')}
            </Button>
            {value.length > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => onChange([])}
                data-testid="custom-field-filter-clear"
                className="min-h-11 md:min-h-8"
              >
                {t('customFields.filterClearBtn')}
              </Button>
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function formatCustomFieldFillSuggestionPreview(
  suggestion: ProjectCustomFieldAiFillSuggestion,
  field: ProjectCustomField | undefined,
  labels: { boolTrue: string; boolFalse: string },
): string {
  const { value } = suggestion;
  switch (suggestion.fieldType) {
    case 'text':
    case 'url':
      return value.textValue ?? '';
    case 'number':
      return value.numericValue ? formatCustomFieldMoneyDisplay(value.numericValue, null) : '';
    case 'money':
      return value.numericValue
        ? formatCustomFieldMoneyDisplay(value.numericValue, value.currencyCode ?? PROJECT_CUSTOM_FIELD_DEFAULT_CURRENCY)
        : '';
    case 'date':
      return value.dateValue ?? '';
    case 'checkbox':
      if (value.boolValue === null || value.boolValue === undefined) return '';
      return value.boolValue ? labels.boolTrue : labels.boolFalse;
    case 'select':
    case 'multi_select': {
      const keys = value.optionKeys ?? [];
      const optMap = new Map((field?.options ?? []).map((o) => [o.key, o.label]));
      return keys.map((k) => optMap.get(k) ?? k).join(', ');
    }
  }
}

export function ProjectTaskVyFillSuggestionsBar({
  slug,
  projectId,
  taskId,
  fields,
  emptyFieldCount,
  disabled = false,
  onApply,
}: {
  slug?: string | undefined;
  projectId: string;
  taskId: string;
  fields: readonly ProjectCustomField[];
  emptyFieldCount: number;
  disabled?: boolean | undefined;
  onApply: (suggestion: ProjectCustomFieldAiFillSuggestion) => Promise<void>;
}) {
  const t = useTranslations('projects');
  const { locale } = useLocaleSetting();
  const [result, setResult] = useState<ProjectCustomFieldsSuggestFillResult | null>(null);
  const [dismissedIds, setDismissedIds] = useState<string[]>([]);
  const [applyingFieldId, setApplyingFieldId] = useState<string | null>(null);

  const suggestFill = useMutation({
    mutationFn: (input: { projectId: string; taskId: string; locale: 'vi' | 'en' }) =>
      (slug ? clientForOrg(slug) : client).projects.customFields.suggestFill(input),
    onSuccess: (data) => {
      setResult(data);
      setDismissedIds([]);
    },
  });

  useEffect(() => {
    setResult(null);
    setDismissedIds([]);
  }, [projectId, taskId]);

  const fieldById = new Map(fields.map((f) => [f.id, f]));
  const visibleSuggestions = (result?.suggestions ?? []).filter((s) => !dismissedIds.includes(s.fieldId));

  if (emptyFieldCount === 0 && !result) return null;

  return (
    <div className="space-y-2" data-testid="custom-fields-vy-fill-bar">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled || emptyFieldCount === 0 || suggestFill.isPending || applyingFieldId !== null}
          loading={suggestFill.isPending}
          onClick={() =>
            suggestFill.mutate({
              projectId,
              taskId,
              locale: locale === 'en' ? 'en' : 'vi',
            })
          }
          data-testid="custom-fields-vy-fill-btn"
          className="min-h-11 text-xs md:min-h-8"
        >
          {suggestFill.isPending ? t('customFields.vyFill.askingBtn') : t('customFields.vyFill.askBtn')}
        </Button>
      </div>

      {suggestFill.error && <ErrorText>{errorMessage(suggestFill.error)}</ErrorText>}

      {result && (
        <div className="space-y-2 rounded-md border border-border bg-card p-2.5" data-testid="custom-fields-vy-fill-results">
          {result.mode === 'deterministic' && (
            <p className="text-xs text-muted-foreground" data-testid="custom-fields-vy-fill-deterministic">
              {result.reason ?? t('customFields.vyFill.deterministicNotice')}
            </p>
          )}
          {visibleSuggestions.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('customFields.vyFill.empty')}</p>
          ) : (
            <ul className="space-y-2">
              {visibleSuggestions.map((item) => {
                const field = fieldById.get(item.fieldId);
                const preview = formatCustomFieldFillSuggestionPreview(item, field, {
                  boolTrue: t('customFields.boolTrue'),
                  boolFalse: t('customFields.boolFalse'),
                });
                const isApplying = applyingFieldId === item.fieldId;
                return (
                  <li
                    key={item.fieldId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/15 p-2"
                    data-testid={`custom-fields-vy-fill-chip-${item.fieldId}`}
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="outline" className="text-xs">
                          {t('customFields.vyFill.proposalBadge')}
                        </Badge>
                        <span className="text-xs font-medium text-foreground">{item.fieldName}:</span>
                        <span className="truncate text-xs font-semibold text-foreground">{preview}</span>
                      </div>
                      <p className="text-xs text-muted-foreground">{item.reason}</p>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        disabled={disabled || applyingFieldId !== null}
                        loading={isApplying}
                        onClick={async () => {
                          setApplyingFieldId(item.fieldId);
                          try {
                            await onApply(item);
                            setDismissedIds((prev) => [...prev, item.fieldId]);
                            toast(t('customFields.vyFill.appliedToast', { name: item.fieldName }));
                          } catch {
                            // Error surfaced by parent mutation.
                          } finally {
                            setApplyingFieldId(null);
                          }
                        }}
                        data-testid={`custom-fields-vy-fill-apply-${item.fieldId}`}
                        className="min-h-11 text-xs md:min-h-8"
                      >
                        {t('customFields.vyFill.applyBtn')}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={applyingFieldId !== null}
                        onClick={() => setDismissedIds((prev) => [...prev, item.fieldId])}
                        data-testid={`custom-fields-vy-fill-dismiss-${item.fieldId}`}
                        className="min-h-11 text-xs text-muted-foreground md:min-h-8"
                      >
                        {t('customFields.vyFill.dismissBtn')}
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

/** Standalone custom field editor section for /$slug/tasks/$id TaskDetailPage. */
export function ProjectTaskCustomFieldsSection({
  slug,
  projectId,
  taskId,
  canWrite,
}: {
  slug: string;
  projectId: string;
  taskId: string;
  canWrite: boolean;
}) {
  const t = useTranslations('projects');
  const fieldsQuery = useQuery(orpc.projects.customFields.list.queryOptions({ input: { projectId } }));
  const boardQuery = useQuery(orpc.projects.board.queryOptions({ input: { projectId, includeCancelled: true } }));
  const taskValues = boardQuery.data?.tasks.find((item) => item.id === taskId)?.customFields ?? [];
  const fields = (fieldsQuery.data?.fields ?? boardQuery.data?.customFields ?? []).filter((f) => f.archivedAt === null);

  const [drafts, setDrafts] = useState<Record<string, CustomFieldInputDraft>>({});
  const [errors, setErrors] = useState<Record<string, 'url' | 'money' | null>>({});

  const setCustomField = useMutation({
    mutationFn: (input: { fieldId: string; value: ProjectCustomFieldWriteValue | null }) =>
      clientForOrg(slug).projects.task.setCustomField({
        projectId,
        taskId,
        fieldId: input.fieldId,
        value: input.value,
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: () => {
      toast(t('customFields.savedToast'));
      void invalidateCustomFieldQueries();
    },
  });
  const resetCustomFieldMutation = setCustomField.reset;

  useEffect(() => {
    const next: Record<string, CustomFieldInputDraft> = {};
    for (const f of fields) {
      const match = taskValues.find((v) => v.fieldId === f.id);
      next[f.id] = draftFromTaskCustomFieldValue(match);
    }
    setDrafts(next);
    setErrors({});
  }, [fieldsQuery.data, boardQuery.data, projectId, taskId]);

  useEffect(() => {
    setErrors({});
    resetCustomFieldMutation();
  }, [projectId, taskId, resetCustomFieldMutation]);

  if (fields.length === 0) return null;

  const filledFieldIds = new Set(taskValues.map((v) => v.fieldId));
  const emptyFieldCount = fields.filter((f) => !filledFieldIds.has(f.id)).length;

  return (
    <section className="space-y-3 rounded-xl border border-border bg-card p-4" data-testid="task-detail-custom-fields">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-foreground">{t('customFields.taskSectionHeading')}</h2>
      </div>
      {canWrite && (
        <ProjectTaskVyFillSuggestionsBar
          slug={slug}
          projectId={projectId}
          taskId={taskId}
          fields={fields}
          emptyFieldCount={emptyFieldCount}
          disabled={!canWrite || setCustomField.isPending}
          onApply={async (suggestion) => {
            await setCustomField.mutateAsync({
              fieldId: suggestion.fieldId,
              value: suggestion.value,
            });
          }}
        />
      )}
      {setCustomField.error && <ErrorText>{errorMessage(setCustomField.error)}</ErrorText>}
      <div className="grid gap-3 sm:grid-cols-2">
        {fields.map((field) => {
          const currentVal = taskValues.find((v) => v.fieldId === field.id);
          const baselineDraft = draftFromTaskCustomFieldValue(currentVal);
          const draft = drafts[field.id] ?? baselineDraft;
          const isDirty = !draftsEqualForField(field.fieldType, draft, baselineDraft);
          return (
            <div key={field.id} className="space-y-2 rounded-lg border border-border/70 bg-muted/15 p-3">
              <ProjectCustomFieldTypedControl
                idPrefix={`task-detail-${taskId}`}
                field={field}
                draft={draft}
                disabled={!canWrite || setCustomField.isPending}
                errorKind={errors[field.id] ?? null}
                onChange={(nextDraft) => {
                  setDrafts((prev) => ({ ...prev, [field.id]: nextDraft }));
                  setErrors((prev) => ({ ...prev, [field.id]: null }));
                }}
              />
              {canWrite && isDirty && (
                <Button
                  type="button"
                  size="sm"
                  disabled={setCustomField.isPending}
                  onClick={() => {
                    const kindErr = validateCustomFieldDraft(field.fieldType, draft);
                    if (kindErr) {
                      setErrors((prev) => ({ ...prev, [field.id]: kindErr }));
                      return;
                    }
                    setCustomField.mutate({
                      fieldId: field.id,
                      value: draftToCustomFieldWriteValue(field.fieldType, draft),
                    });
                  }}
                  data-testid={`task-detail-save-cf-${field.id}`}
                  className="min-h-11 md:min-h-8"
                >
                  {t('customFields.saveBtn')}
                </Button>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** Inline editable custom field cell for List view rows (#7604). */
export function ProjectListInlineCustomFieldCell({
  slug,
  projectId,
  taskId,
  taskTitle,
  field,
  value,
  canEdit,
  checkedOut = false,
  formatDate,
}: {
  slug: string;
  projectId?: string | undefined;
  taskId: string;
  taskTitle: string;
  field: ProjectCustomField;
  value?: ProjectTaskCustomFieldValue | undefined;
  canEdit: boolean;
  checkedOut?: boolean | undefined;
  formatDate?: ((iso: string) => string) | undefined;
}) {
  const t = useTranslations('projects');
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<CustomFieldInputDraft>(() => draftFromTaskCustomFieldValue(value));
  const [errorKind, setErrorKind] = useState<'url' | 'money' | null>(null);
  const [optimisticBool, setOptimisticBool] = useState<boolean | null>(null);

  useEffect(() => {
    setOptimisticBool(null);
  }, [value?.boolValue]);

  const setCustomField = useMutation({
    mutationFn: (nextValue: ProjectCustomFieldWriteValue | null) =>
      clientForOrg(slug).projects.task.setCustomField({
        projectId: projectId ?? '',
        taskId,
        fieldId: field.id,
        value: nextValue,
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: () => {
      setOpen(false);
      setErrorKind(null);
      void invalidateCustomFieldQueries();
    },
    onError: (err) => {
      setOptimisticBool(null);
      if (field.fieldType === 'checkbox') {
        toast(errorMessage(err));
      }
    },
  });

  const formatted = value
    ? formatCustomFieldValueText(
        value,
        field,
        {
          boolTrue: t('customFields.boolTrue'),
          boolFalse: t('customFields.boolFalse'),
        },
        formatDate,
      )
    : null;

  const interactive = canEdit && Boolean(projectId) && !checkedOut;

  if (!interactive) {
    if (!formatted) return null;
    return (
      <span
        className="inline-flex max-w-full items-center gap-1 text-muted-foreground"
        data-testid={`list-custom-field-val-${taskId}-${field.id}`}
      >
        <span className="font-medium text-foreground">{field.name}:</span>
        {formatted.url ? (
          <a
            href={formatted.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-11 items-center truncate rounded text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6"
          >
            {formatted.text}
          </a>
        ) : (
          <span className="truncate tabular-nums">{formatted.text}</span>
        )}
      </span>
    );
  }

  if (field.fieldType === 'checkbox') {
    const checked = optimisticBool !== null ? optimisticBool : value?.boolValue === true;
    const boolLabel = checked ? t('customFields.boolTrue') : t('customFields.boolFalse');
    return (
      <button
        type="button"
        role="checkbox"
        aria-checked={checked}
        aria-label={`${field.name}: ${boolLabel} (${taskTitle})`}
        disabled={setCustomField.isPending}
        onClick={() => {
          const next = !checked;
          setOptimisticBool(next);
          setCustomField.mutate({ boolValue: next });
        }}
        data-testid={`list-custom-field-val-${taskId}-${field.id}`}
        className="inline-flex min-h-11 items-center gap-1.5 rounded-md border border-border/70 bg-muted/20 px-2 text-xs text-foreground transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7"
      >
        <span
          aria-hidden="true"
          className={`grid size-3.5 shrink-0 place-items-center rounded border text-xs ${
            checked ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-card text-transparent'
          }`}
        >
          ✓
        </span>
        <span className="font-medium">{field.name}:</span>
        <span className="text-muted-foreground">{boolLabel}</span>
      </button>
    );
  }

  const displayText = formatted ? formatted.text : t('customFields.emptyValue');

  const handleSave = () => {
    const kindErr = validateCustomFieldDraft(field.fieldType, draft);
    if (kindErr !== null) {
      setErrorKind(kindErr);
      return;
    }
    setErrorKind(null);
    setCustomField.mutate(draftToCustomFieldWriteValue(field.fieldType, draft));
  };

  return (
    <span className="inline-flex max-w-full items-center gap-1" data-testid={`list-custom-field-val-${taskId}-${field.id}`}>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) {
            setDraft(draftFromTaskCustomFieldValue(value));
            setErrorKind(null);
            setCustomField.reset();
          }
        }}
      >
        <PopoverTrigger
          render={
            <button
              type="button"
              aria-label={`${field.name}: ${displayText} (${taskTitle})`}
              data-testid={`list-custom-field-edit-${taskId}-${field.id}`}
              className="inline-flex min-h-11 max-w-full items-center gap-1 rounded-md border border-transparent px-1.5 text-left text-xs text-muted-foreground transition-colors hover:border-border hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7"
            />
          }
        >
          <span className="font-medium text-foreground">{field.name}:</span>
          <span className="truncate tabular-nums text-muted-foreground">{displayText}</span>
        </PopoverTrigger>
        <PopoverContent
          className="w-72 space-y-2.5"
          data-testid={`list-custom-field-popover-${taskId}-${field.id}`}
        >
          <ProjectCustomFieldTypedControl
            idPrefix={`list-inline-${taskId}`}
            field={field}
            draft={draft}
            disabled={setCustomField.isPending}
            errorKind={errorKind}
            onChange={(nextDraft) => {
              setDraft(nextDraft);
              setErrorKind(null);
            }}
          />
          {setCustomField.error && <ErrorText>{errorMessage(setCustomField.error)}</ErrorText>}
          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={setCustomField.isPending}
              onClick={() => setOpen(false)}
              className="min-h-11 md:min-h-8"
            >
              {t('customFields.cancelBtn')}
            </Button>
            <Button
              type="button"
              size="sm"
              loading={setCustomField.isPending}
              onClick={handleSave}
              data-testid={`list-custom-field-save-${taskId}-${field.id}`}
              className="min-h-11 md:min-h-8"
            >
              {t('customFields.saveBtn')}
            </Button>
          </div>
        </PopoverContent>
      </Popover>
      {formatted?.url && (
        <a
          href={formatted.url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={t('customFields.inlineOpenLinkAria', { field: field.name })}
          className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded text-link hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7 md:min-w-7"
        >
          <ProjectIcon name="link" className="size-3.5" />
        </a>
      )}
    </span>
  );
}
