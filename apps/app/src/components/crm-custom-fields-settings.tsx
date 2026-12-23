// SPDX-License-Identifier: AGPL-3.0-only
// Owner/Admin management panel for CRM Custom Fields on Contacts, Companies, and Deals (#12122, Wave D2).
// Supports creating, editing, archiving, and restoring up to 25 active fields per entity type across all 6 types
// (text, number, decimal, date, boolean, select) with PDPL data_class tagging and 44px mobile touch targets.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  CRM_CUSTOM_FIELD_DATA_CLASSES,
  CRM_CUSTOM_FIELD_ENTITY_TYPES,
  CRM_CUSTOM_FIELD_KEY_RE,
  CRM_CUSTOM_FIELD_MAX_ACTIVE,
  CRM_CUSTOM_FIELD_NAME_MAX,
  CRM_CUSTOM_FIELD_OPTION_COLORS,
  CRM_CUSTOM_FIELD_OPTIONS_MAX,
  CRM_CUSTOM_FIELD_TYPES,
  slugifyCustomFieldKey,
  slugifyCustomFieldOptionKey,
  type CrmCustomFieldDataClass,
  type CrmCustomFieldDefinition,
  type CrmCustomFieldEntityType,
  type CrmCustomFieldOption,
  type CrmCustomFieldOptionColor,
  type CrmCustomFieldType,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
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
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

interface OptionDraft {
  key: string;
  label: string;
  color: CrmCustomFieldOptionColor;
}

const DEFAULT_OPTION_COLOR: CrmCustomFieldOptionColor = 'slate';

function invalidateCrmCustomFields() {
  void queryClient.invalidateQueries({ queryKey: orpc.crm.crmCustomFields.list.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.crmCustomFields.valuesGet.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.crmCustomFields.valuesBatch.key() });
}

export function CrmCustomFieldsSettings({ canManage }: { canManage: boolean }) {
  const t = useTranslations('crmCustomFields');
  const common = useTranslations('common');
  const [entityType, setEntityType] = useState<CrmCustomFieldEntityType>('contact');
  const [includeArchived, setIncludeArchived] = useState(false);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<CrmCustomFieldDefinition | null>(null);
  const [name, setName] = useState('');
  const [keyDraft, setKeyDraft] = useState('');
  const [keyTouched, setKeyTouched] = useState(false);
  const [fieldType, setFieldType] = useState<CrmCustomFieldType>('text');
  const [dataClass, setDataClass] = useState<CrmCustomFieldDataClass>('internal');
  const [options, setOptions] = useState<OptionDraft[]>([{ key: '', label: '', color: DEFAULT_OPTION_COLOR }]);
  const [formError, setFormError] = useState<string | null>(null);

  const nameId = useId();
  const keyId = useId();
  const typeId = useId();
  const dataClassId = useId();

  const definitionsQuery = useQuery({
    ...orpc.crm.crmCustomFields.list.queryOptions({
      input: { entityType, includeArchived },
    }),
    retry: false,
  });

  const definitions = Array.isArray(definitionsQuery.data) ? definitionsQuery.data : [];
  const activeCount = definitions.filter((d) => d.archivedAt === null).length;
  const atCap = activeCount >= CRM_CUSTOM_FIELD_MAX_ACTIVE;

  const createMutation = useMutation(
    orpc.crm.crmCustomFields.create.mutationOptions({
      onSuccess: () => {
        invalidateCrmCustomFields();
        setDialogOpen(false);
        setFormError(null);
      },
      onError: (err) => setFormError(errorMessage(err)),
    }),
  );

  const updateMutation = useMutation(
    orpc.crm.crmCustomFields.update.mutationOptions({
      onSuccess: () => {
        invalidateCrmCustomFields();
        setDialogOpen(false);
        setFormError(null);
      },
      onError: (err) => setFormError(errorMessage(err)),
    }),
  );

  const archiveMutation = useMutation(
    orpc.crm.crmCustomFields.archive.mutationOptions({
      onSuccess: () => {
        invalidateCrmCustomFields();
      },
    }),
  );

  const openCreate = () => {
    setEditing(null);
    setName('');
    setKeyDraft('');
    setKeyTouched(false);
    setFieldType('text');
    setDataClass('internal');
    setOptions([{ key: '', label: '', color: DEFAULT_OPTION_COLOR }]);
    setFormError(null);
    createMutation.reset();
    updateMutation.reset();
    setDialogOpen(true);
  };

  const openEdit = (def: CrmCustomFieldDefinition) => {
    setEditing(def);
    setName(def.name);
    setKeyDraft(def.key);
    setKeyTouched(true);
    setFieldType(def.fieldType);
    setDataClass(def.dataClass);
    const existingOpts = def.options ?? [];
    setOptions(
      existingOpts.length > 0
        ? existingOpts.map((opt) => ({ key: opt.key, label: opt.label, color: opt.colorToken ?? DEFAULT_OPTION_COLOR }))
        : [{ key: '', label: '', color: DEFAULT_OPTION_COLOR }],
    );
    setFormError(null);
    createMutation.reset();
    updateMutation.reset();
    setDialogOpen(true);
  };

  const handleNameChange = (nextName: string) => {
    setName(nextName);
    if (!editing && !keyTouched) {
      setKeyDraft(slugifyCustomFieldKey(nextName));
    }
  };

  const handleAddOption = () => {
    if (options.length >= CRM_CUSTOM_FIELD_OPTIONS_MAX) return;
    setOptions((prev) => [...prev, { key: '', label: '', color: DEFAULT_OPTION_COLOR }]);
  };

  const handleOptionLabelChange = (idx: number, nextLabel: string) => {
    setOptions((prev) =>
      prev.map((opt, i) => {
        if (i !== idx) return opt;
        const nextKey = opt.key && (editing?.options ?? []).some((o) => o.key === opt.key)
          ? opt.key
          : slugifyCustomFieldOptionKey(nextLabel);
        return { ...opt, label: nextLabel, key: nextKey };
      }),
    );
  };

  const handleOptionColorChange = (idx: number, nextColor: CrmCustomFieldOptionColor) => {
    setOptions((prev) => prev.map((opt, i) => (i === idx ? { ...opt, color: nextColor } : opt)));
  };

  const handleRemoveOption = (idx: number) => {
    setOptions((prev) => (prev.length <= 1 ? prev : prev.filter((_, i) => i !== idx)));
  };

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setFormError(null);

    const trimmedName = name.trim();
    if (!trimmedName) {
      setFormError(t('settings.nameLabel'));
      return;
    }

    let preparedOptions: CrmCustomFieldOption[] | undefined;
    if (fieldType === 'select') {
      const seenKeys = new Set<string>();
      const built: CrmCustomFieldOption[] = [];
      for (const opt of options) {
        const label = opt.label.trim();
        if (!label) continue;
        let key = opt.key.trim() || slugifyCustomFieldOptionKey(label);
        if (!key) key = `opt_${built.length + 1}`;
        let suffix = 2;
        const baseKey = key;
        while (seenKeys.has(key)) {
          key = `${baseKey.slice(0, 36)}_${suffix}`;
          suffix += 1;
        }
        seenKeys.add(key);
        built.push({ key, label, colorToken: opt.color });
      }
      if (built.length === 0) {
        setFormError(t('settings.optionsRequiredError'));
        return;
      }
      preparedOptions = built;
    }

    if (editing) {
      updateMutation.mutate({
        id: editing.id,
        name: trimmedName,
        dataClass,
        ...(fieldType === 'select' && preparedOptions ? { options: preparedOptions } : {}),
      });
      return;
    }

    const finalKey = (keyDraft.trim() || slugifyCustomFieldKey(trimmedName)).toLowerCase();
    if (!CRM_CUSTOM_FIELD_KEY_RE.test(finalKey)) {
      setFormError(t('settings.keyHint'));
      return;
    }

    createMutation.mutate({
      entityType,
      name: trimmedName,
      key: finalKey,
      fieldType,
      dataClass,
      ...(fieldType === 'select' && preparedOptions ? { options: preparedOptions } : {}),
    });
  };

  const isSaving = createMutation.isPending || updateMutation.isPending;

  return (
    <Card className="space-y-4 p-4" data-testid="crm-custom-fields-settings">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h3 className="text-base font-semibold text-foreground">{t('sectionTitle')}</h3>
          <p className="text-sm text-muted-foreground">{t('sectionSubtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={atCap ? 'warning' : 'secondary'} data-testid="crm-cf-cap-badge">
            {t('settings.capCount', { count: String(activeCount), max: String(CRM_CUSTOM_FIELD_MAX_ACTIVE) })}
          </Badge>
          {canManage && (
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              disabled={atCap}
              onClick={openCreate}
              data-testid="crm-cf-add-button"
            >
              {t('settings.addButton')}
            </Button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs
          value={entityType}
          onValueChange={(next) => setEntityType(next as CrmCustomFieldEntityType)}
        >
          <TabsList aria-label={t('sectionTitle')}>
            {CRM_CUSTOM_FIELD_ENTITY_TYPES.map((et) => (
              <TabsTrigger key={et} value={et} data-testid={`crm-cf-tab-${et}`}>
                {t(`entityTypes.${et}`)}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>

        <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground">
          <Checkbox
            checked={includeArchived}
            onCheckedChange={(checked) => setIncludeArchived(checked === true)}
            data-testid="crm-cf-show-archived"
          />
          <span>{t('settings.showArchived')}</span>
        </label>
      </div>

      {atCap && (
        <p className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground" role="status">
          {t('settings.capReached')}
        </p>
      )}

      {definitionsQuery.error && <ErrorText>{errorMessage(definitionsQuery.error)}</ErrorText>}
      {archiveMutation.error && <ErrorText>{errorMessage(archiveMutation.error)}</ErrorText>}

      {definitions.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border p-4 text-sm text-muted-foreground" data-testid="crm-cf-empty">
          {t('settings.empty')}
        </p>
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border" data-testid="crm-cf-list">
          {definitions.map((def) => {
            const isArchived = def.archivedAt !== null;
            return (
              <li
                key={def.id}
                className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5"
                data-testid={`crm-cf-row-${def.key}`}
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-medium text-foreground">{def.name}</span>
                    <Badge variant="outline">{t(`fieldTypes.${def.fieldType}`)}</Badge>
                    {def.dataClass === 'pii' && <Badge variant="warning">{t('settings.piiBadge')}</Badge>}
                    {isArchived && <Badge variant="outline">{t('settings.archivedBadge')}</Badge>}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    <code>{def.key}</code>
                    {def.fieldType === 'select' && (def.options ?? []).length > 0
                      ? ` · ${(def.options ?? []).map((o) => o.label).join(', ')}`
                      : ''}
                  </p>
                </div>

                {canManage && (
                  <div className="flex shrink-0 items-center gap-1.5">
                    {!isArchived && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        onClick={() => openEdit(def)}
                        data-testid={`crm-cf-edit-${def.key}`}
                      >
                        {t('settings.editButton')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={PHONE_TARGET}
                      disabled={archiveMutation.isPending || (isArchived && atCap)}
                      onClick={() => archiveMutation.mutate({ id: def.id, archived: !isArchived })}
                      data-testid={`crm-cf-archive-${def.key}`}
                    >
                      {isArchived ? t('settings.unarchiveButton') : t('settings.archiveButton')}
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <Dialog
        open={dialogOpen}
        onOpenChange={(open) => {
          if (!open && !isSaving) {
            setDialogOpen(false);
            setFormError(null);
          }
        }}
      >
        <DialogContent closeLabel={common('close')} data-testid="crm-cf-dialog">
          <DialogHeader>
            <DialogTitle>{editing ? t('settings.dialogEditTitle') : t('settings.dialogCreateTitle')}</DialogTitle>
            <DialogDescription>{t('settings.dialogDescription')}</DialogDescription>
          </DialogHeader>

          <form className="space-y-4" onSubmit={handleSubmit}>
            <div className="space-y-1.5">
              <Label htmlFor={nameId}>{t('settings.nameLabel')}</Label>
              <Input
                id={nameId}
                maxLength={CRM_CUSTOM_FIELD_NAME_MAX}
                placeholder={t('settings.namePlaceholder')}
                value={name}
                onChange={(e) => handleNameChange(e.target.value)}
                required
                data-testid="crm-cf-name-input"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={keyId}>{t('settings.keyLabel')}</Label>
              <Input
                id={keyId}
                maxLength={40}
                value={keyDraft}
                disabled={Boolean(editing)}
                onChange={(e) => {
                  setKeyTouched(true);
                  setKeyDraft(e.target.value);
                }}
                data-testid="crm-cf-key-input"
              />
              <p className="text-xs text-muted-foreground">{t('settings.keyHint')}</p>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={typeId}>{t('settings.typeLabel')}</Label>
                <NativeSelect
                  id={typeId}
                  value={fieldType}
                  disabled={Boolean(editing)}
                  onChange={(e) => setFieldType(e.target.value as CrmCustomFieldType)}
                  data-testid="crm-cf-type-select"
                >
                  {CRM_CUSTOM_FIELD_TYPES.map((ft) => (
                    <NativeSelectOption key={ft} value={ft}>
                      {t(`fieldTypes.${ft}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={dataClassId}>{t('settings.dataClassLabel')}</Label>
                <NativeSelect
                  id={dataClassId}
                  value={dataClass}
                  onChange={(e) => setDataClass(e.target.value as CrmCustomFieldDataClass)}
                  data-testid="crm-cf-dataclass-select"
                >
                  {CRM_CUSTOM_FIELD_DATA_CLASSES.map((dc) => (
                    <NativeSelectOption key={dc} value={dc}>
                      {t(`dataClasses.${dc}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>

            {dataClass === 'pii' && (
              <p className="rounded-md border border-warning/40 bg-warning/10 p-2.5 text-xs text-foreground" data-testid="crm-cf-pii-hint">
                {t('settings.piiHint')}
              </p>
            )}

            {fieldType === 'select' && (
              <div className="space-y-2 rounded-lg border border-border/70 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">{t('settings.optionsLabel')}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    disabled={options.length >= CRM_CUSTOM_FIELD_OPTIONS_MAX}
                    onClick={handleAddOption}
                    data-testid="crm-cf-add-option"
                  >
                    {t('settings.addOption')}
                  </Button>
                </div>
                <div className="space-y-2">
                  {options.map((opt, idx) => (
                    <div key={idx} className="flex items-center gap-2">
                      <Input
                        value={opt.label}
                        placeholder={t('settings.optionPlaceholder', { index: String(idx + 1) })}
                        onChange={(e) => handleOptionLabelChange(idx, e.target.value)}
                        data-testid={`crm-cf-option-label-${idx}`}
                      />
                      <NativeSelect
                        size="sm"
                        aria-label={t('settings.optionColorLabel', { index: String(idx + 1) })}
                        value={opt.color}
                        onChange={(e) => handleOptionColorChange(idx, e.target.value as CrmCustomFieldOptionColor)}
                        className="w-28 shrink-0"
                      >
                        {CRM_CUSTOM_FIELD_OPTION_COLORS.map((c) => (
                          <NativeSelectOption key={c} value={c}>
                            {t(`settings.optionColors.${c}`)}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                      {options.length > 1 && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className={PHONE_TARGET}
                          aria-label={t('settings.removeOption')}
                          onClick={() => handleRemoveOption(idx)}
                        >
                          ×
                        </Button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {formError && <ErrorText>{formError}</ErrorText>}

            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                className={PHONE_TARGET}
                disabled={isSaving}
                onClick={() => setDialogOpen(false)}
              >
                {t('settings.cancel')}
              </Button>
              <Button type="submit" className={PHONE_TARGET} loading={isSaving} data-testid="crm-cf-save-button">
                {t('settings.save')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
