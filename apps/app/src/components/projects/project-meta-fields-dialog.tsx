// SPDX-License-Identifier: AGPL-3.0-only
// Wave 24 Slice 2 (#9477, Refs #9475): Org-wide Project Meta Fields manager dialog
// (CRUD, reorder, archive, 1-click VN SME pack, @Vy ProposalSurface advisor) and typed field inputs.
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  PROJECT_CUSTOM_FIELD_OPTION_COLORS,
  PROJECT_CUSTOM_FIELD_OPTION_LABEL_MAX,
  PROJECT_META_FIELDS_MAX,
  PROJECT_META_FIELD_CURRENCY_PATTERN,
  PROJECT_META_FIELD_DEFAULT_CURRENCY,
  PROJECT_META_FIELD_LABEL_MAX,
  PROJECT_META_FIELD_OPTIONS_MAX,
  PROJECT_META_FIELD_TEXT_MAX,
  PROJECT_META_FIELD_TYPES,
  type ProjectMetaField,
  type ProjectMetaFieldAiSchemaSuggestion,
  type ProjectMetaFieldOption,
  type ProjectMetaFieldType,
  type ProjectMetaFieldsListResult,
  type ProjectMetaFieldsSuggestSchemaResult,
  type ProjectCustomFieldOptionColor,
} from '@ludy/kernel-contract';
import { money, toMoney } from '@ludy/l10n-vn';
import { useEffect, useId, useRef, useState, type FormEvent, type RefObject } from 'react';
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
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { useFormat, useLocaleSetting } from '../../i18n/provider.tsx';
import * as apiModule from '../../lib/api.ts';
import { createOrgScopedKeepPreviousData, getCacheEpoch } from '../../lib/cache-epoch.ts';
import { useCoworkerNames } from '../../lib/coworker-names.ts';
import { isImeComposing } from '../../lib/ime.ts';
import { isSameOrgContext, readLiveOrgSlug } from '../../lib/notes-cache-guard.ts';
import {
  META_FIELD_CURRENCIES,
  VN_SME_META_FIELD_PACK,
  metaFieldOptionKeyFromLabel,
  planMetaFieldPackInstall,
  reorderMetaFieldIds,
  type MetaFieldDraftErrorKind,
  type MetaFieldInputDraft,
} from '../../lib/project-meta-fields.ts';
import { PROJECT_LABEL_SWATCH } from '../../lib/projects.ts';
import { toast } from '../../lib/toast.ts';
import { ConfirmDialog } from '../confirm-dialog.tsx';
import { DateInput } from '../date-input.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';

function errorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string') return code;
  const data = (error as { data?: { code?: unknown } }).data;
  return typeof data?.code === 'string' ? data.code : undefined;
}

function getScopedMetaClient(orgSlug: string): typeof apiModule.client | null {
  // Partial vi.mock namespace proxies throw when reading omitted optional exports (#9331).
  let clientForOrgFn: ((s: string) => typeof apiModule.client) | undefined;
  try {
    clientForOrgFn = (apiModule as { clientForOrg?: (s: string) => typeof apiModule.client }).clientForOrg;
  } catch {
    clientForOrgFn = undefined;
  }
  if (orgSlug && typeof clientForOrgFn === 'function') {
    return clientForOrgFn(orgSlug);
  }
  try {
    return (apiModule as { client?: typeof apiModule.client }).client ?? null;
  } catch {
    return null;
  }
}

function metaClientCall(orgSlug: string): typeof apiModule.client {
  const scoped = getScopedMetaClient(orgSlug);
  if (scoped) return scoped;
  return apiModule.client;
}

function guardSameOrgEpoch(
  originOrg: string,
  activeSlugRef: RefObject<string>,
  originEpoch: number,
): boolean {
  if (getCacheEpoch(apiModule.queryClient) !== originEpoch) return false;
  if (!originOrg) return true;
  return isSameOrgContext(originOrg, activeSlugRef);
}

interface DraftOptionRow {
  key: string;
  label: string;
  colorToken: ProjectCustomFieldOptionColor;
}

function MetaOptionsEditor({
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
    if (!trimmed || options.length >= PROJECT_META_FIELD_OPTIONS_MAX) return;
    const base = metaFieldOptionKeyFromLabel(trimmed, options.length);
    const existingKeys = new Set(options.map((o) => o.key));
    let key = base;
    let n = 2;
    while (existingKeys.has(key)) {
      key = `${base.slice(0, 34)}_${n}`;
      n += 1;
    }
    onChange([
      ...options,
      {
        key,
        label: trimmed.slice(0, PROJECT_CUSTOM_FIELD_OPTION_LABEL_MAX),
        colorToken: newColor,
      },
    ]);
    setNewLabel('');
  };

  return (
    <div className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5">
      <p className="text-xs font-medium text-foreground">{t('metaFields.optionsHeading')}</p>
      {options.length > 0 && (
        <ul className="space-y-1.5">
          {options.map((opt, idx) => (
            <li key={opt.key} className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className={`size-2.5 shrink-0 rounded-full ${PROJECT_LABEL_SWATCH[opt.colorToken]}`}
                  aria-hidden="true"
                />
                <span className="truncate text-xs text-foreground">{opt.label}</span>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={disabled}
                aria-label={t('metaFields.removeOptionAria', { label: opt.label })}
                onClick={() => onChange(options.filter((_, i) => i !== idx))}
                className="min-h-11 px-2 text-xs text-destructive md:min-h-7"
              >
                {t('metaFields.removeOptionBtn')}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="text"
          maxLength={PROJECT_CUSTOM_FIELD_OPTION_LABEL_MAX}
          disabled={disabled || options.length >= PROJECT_META_FIELD_OPTIONS_MAX}
          placeholder={t('metaFields.optionLabelPlaceholder')}
          value={newLabel}
          onChange={(e) => setNewLabel(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              if (isImeComposing(e)) return;
              e.preventDefault();
              addOption();
            }
          }}
          data-testid="meta-field-option-input"
          className="min-w-36 flex-1 max-md:min-h-11"
        />
        <NativeSelect
          aria-label={t('metaFields.optionColorLabel')}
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
          disabled={disabled || !newLabel.trim() || options.length >= PROJECT_META_FIELD_OPTIONS_MAX}
          onClick={addOption}
          data-testid="meta-field-add-option-btn"
          className="min-h-11 md:min-h-9"
        >
          {t('metaFields.addOptionBtn')}
        </Button>
      </div>
    </div>
  );
}

export function ProjectMetaFieldsDialog({
  open,
  onOpenChange,
  orgSlug,
  canManage,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  orgSlug: string;
  canManage?: boolean | undefined;
}) {
  // #9293: Lazy-mount dialog body and queries strictly when open.
  if (!open) return null;
  return (
    <ProjectMetaFieldsDialogContent
      key={orgSlug || 'default'}
      onOpenChange={onOpenChange}
      orgSlug={orgSlug}
      canManageProp={canManage}
    />
  );
}

interface OrgEpochContext {
  originOrg: string;
  originEpoch: number;
}

function ProjectMetaFieldsDialogContent({
  onOpenChange,
  orgSlug,
  canManageProp,
}: {
  onOpenChange: (open: boolean) => void;
  orgSlug: string;
  canManageProp?: boolean | undefined;
}) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const { locale } = useLocaleSetting();
  const gmName = useCoworkerNames().gm;
  const formId = useId();

  const activeSlugRef = useRef(orgSlug);
  activeSlugRef.current = orgSlug;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [showArchived, setShowArchived] = useState(false);
  const [label, setLabel] = useState('');
  const [fieldType, setFieldType] = useState<ProjectMetaFieldType>('text');
  const [currencyCode, setCurrencyCode] = useState<string>(PROJECT_META_FIELD_DEFAULT_CURRENCY);
  const [options, setOptions] = useState<DraftOptionRow[]>([]);
  const [formError, setFormError] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editOptions, setEditOptions] = useState<DraftOptionRow[]>([]);
  const [archiveTarget, setArchiveTarget] = useState<ProjectMetaField | null>(null);
  const [installingPack, setInstallingPack] = useState(false);
  const [vySchemaResult, setVySchemaResult] = useState<ProjectMetaFieldsSuggestSchemaResult | null>(null);
  const [selectedVyKeys, setSelectedVyKeys] = useState<string[]>([]);
  const [applyingVySchema, setApplyingVySchema] = useState(false);

  const listQueryOptions = apiModule.orpc.projects.metaFields.list.queryOptions({
    input: { includeArchived: true },
  });
  const listQuery = useQuery<ProjectMetaFieldsListResult>({
    queryKey: listQueryOptions.queryKey,
    queryFn: async () => {
      const originOrg = orgSlug;
      const originEpoch = getCacheEpoch(apiModule.queryClient);
      const scoped = getScopedMetaClient(originOrg);
      const result = scoped
        ? await scoped.projects.metaFields.list({ includeArchived: true })
        : await apiModule.orpc.projects.metaFields.list.call({ includeArchived: true });
      if (!guardSameOrgEpoch(originOrg, activeSlugRef, originEpoch)) {
        throw new Error('Stale org context');
      }
      return result;
    },
    placeholderData: createOrgScopedKeepPreviousData(apiModule.queryClient, orgSlug, () => readLiveOrgSlug()),
  });

  const allFields = listQuery.data?.fields ?? [];
  const activeFields = allFields.filter((f) => f.archivedAt === null);
  const archivedFields = allFields.filter((f) => f.archivedAt !== null);
  const activeCount = activeFields.length;
  const maxFields = listQuery.data?.maxFields ?? PROJECT_META_FIELDS_MAX;
  const atLimit = activeCount >= maxFields;
  const canManage = listQuery.data?.canManage ?? canManageProp ?? false;

  const invalidateForContext = (ctx: OrgEpochContext): Promise<void> => {
    if (!guardSameOrgEpoch(ctx.originOrg, activeSlugRef, ctx.originEpoch)) {
      return Promise.resolve();
    }
    return apiModule.queryClient.invalidateQueries({ queryKey: apiModule.orpc.projects.key() });
  };

  const captureContext = (): OrgEpochContext => ({
    originOrg: orgSlug,
    originEpoch: getCacheEpoch(apiModule.queryClient),
  });

  const createField = useMutation({
    mutationFn: async (vars: {
      ctx: OrgEpochContext;
      payload: Parameters<typeof apiModule.client.projects.metaFields.create>[0];
    }) => metaClientCall(vars.ctx.originOrg).projects.metaFields.create(vars.payload),
    onSuccess: (_data, vars) => {
      if (!mountedRef.current || !guardSameOrgEpoch(vars.ctx.originOrg, activeSlugRef, vars.ctx.originEpoch)) {
        return;
      }
      setLabel('');
      setOptions([]);
      setCurrencyCode(PROJECT_META_FIELD_DEFAULT_CURRENCY);
      setFormError(null);
      void invalidateForContext(vars.ctx);
    },
  });

  const updateField = useMutation({
    mutationFn: async (vars: {
      ctx: OrgEpochContext;
      payload: Parameters<typeof apiModule.client.projects.metaFields.update>[0];
    }) => metaClientCall(vars.ctx.originOrg).projects.metaFields.update(vars.payload),
    onSuccess: (_data, vars) => {
      if (!mountedRef.current || !guardSameOrgEpoch(vars.ctx.originOrg, activeSlugRef, vars.ctx.originEpoch)) {
        return;
      }
      setEditingId(null);
      setFormError(null);
      void invalidateForContext(vars.ctx);
    },
  });

  const archiveField = useMutation({
    mutationFn: async (vars: {
      ctx: OrgEpochContext;
      payload: Parameters<typeof apiModule.client.projects.metaFields.archive>[0];
    }) => metaClientCall(vars.ctx.originOrg).projects.metaFields.archive(vars.payload),
    onSuccess: (_data, vars) => {
      if (!mountedRef.current || !guardSameOrgEpoch(vars.ctx.originOrg, activeSlugRef, vars.ctx.originEpoch)) {
        return;
      }
      setArchiveTarget(null);
      void invalidateForContext(vars.ctx);
    },
  });

  const reorderFields = useMutation({
    mutationFn: async (vars: {
      ctx: OrgEpochContext;
      payload: Parameters<typeof apiModule.client.projects.metaFields.reorder>[0];
    }) => metaClientCall(vars.ctx.originOrg).projects.metaFields.reorder(vars.payload),
    onSuccess: (_data, vars) => {
      if (!mountedRef.current || !guardSameOrgEpoch(vars.ctx.originOrg, activeSlugRef, vars.ctx.originEpoch)) {
        return;
      }
      void invalidateForContext(vars.ctx);
    },
  });

  const suggestSchema = useMutation({
    mutationFn: async (vars: { ctx: OrgEpochContext; locale: 'vi' | 'en' }) =>
      metaClientCall(vars.ctx.originOrg).projects.metaFields.suggestSchema({ locale: vars.locale }),
    onSuccess: (data, vars) => {
      if (!mountedRef.current || !guardSameOrgEpoch(vars.ctx.originOrg, activeSlugRef, vars.ctx.originEpoch)) {
        return;
      }
      setVySchemaResult(data);
      const activeKeySet = new Set(activeFields.map((f) => f.key.toLowerCase()));
      const activeLabelSet = new Set(activeFields.map((f) => f.label.toLowerCase()));
      const initialKeys = data.suggestions
        .filter((s) => !activeKeySet.has(s.key.toLowerCase()) && !activeLabelSet.has(s.label.toLowerCase()))
        .slice(0, Math.max(0, maxFields - activeFields.length))
        .map((s) => s.key);
      setSelectedVyKeys(initialKeys);
    },
  });

  const packPlan = planMetaFieldPackInstall(activeFields, VN_SME_META_FIELD_PACK, maxFields);

  const resetMutationErrors = () => {
    createField.reset();
    updateField.reset();
    archiveField.reset();
    reorderFields.reset();
    suggestSchema.reset();
  };

  const handleInstallPack = async () => {
    if (!canManage || installingPack || createField.isPending || packPlan.toCreate.length === 0) return;
    const ctx = captureContext();
    setFormError(null);
    resetMutationErrors();
    setInstallingPack(true);
    let createdCount = 0;
    try {
      for (const item of packPlan.toCreate) {
        if (!mountedRef.current || !guardSameOrgEpoch(ctx.originOrg, activeSlugRef, ctx.originEpoch)) {
          return;
        }
        try {
          await createField.mutateAsync({
            ctx,
            payload: {
              key: item.key,
              label: item.label,
              fieldType: item.fieldType,
              ...(item.fieldType === 'money'
                ? { currencyCode: item.currencyCode ?? PROJECT_META_FIELD_DEFAULT_CURRENCY }
                : {}),
              idempotencyKey: crypto.randomUUID(),
            },
          });
          createdCount += 1;
        } catch (err) {
          const code = errorCodeOf(err);
          // Skip idempotently if an admin in another tab created the same key or label concurrently.
          if (code === 'META_FIELD_KEY_TAKEN' || code === 'META_FIELD_LABEL_TAKEN') {
            if (mountedRef.current) createField.reset();
            continue;
          }
          throw err;
        }
      }
      if (!mountedRef.current || !guardSameOrgEpoch(ctx.originOrg, activeSlugRef, ctx.originEpoch)) {
        return;
      }
      if (createdCount > 0) {
        toast(t('metaFields.pack.appliedToast', { count: String(createdCount) }), 'success');
      }
    } catch {
      // Mutation error surfaces via createField.error.
    } finally {
      if (mountedRef.current) {
        setInstallingPack(false);
      }
      await invalidateForContext(ctx);
    }
  };

  const handleApplyVySchema = async () => {
    if (!canManage || !vySchemaResult || applyingVySchema || createField.isPending) return;
    const remainingSlots = Math.max(0, maxFields - activeFields.length);
    const picked = vySchemaResult.suggestions
      .filter((s) => selectedVyKeys.includes(s.key))
      .slice(0, remainingSlots);
    if (picked.length === 0) return;
    const ctx = captureContext();
    setFormError(null);
    resetMutationErrors();
    setApplyingVySchema(true);
    const createdKeys = new Set<string>();
    try {
      for (const item of picked) {
        if (!mountedRef.current || !guardSameOrgEpoch(ctx.originOrg, activeSlugRef, ctx.originEpoch)) {
          return;
        }
        await createField.mutateAsync({
          ctx,
          payload: {
            key: item.key,
            label: item.label,
            fieldType: item.fieldType,
            ...(item.fieldType === 'money'
              ? { currencyCode: item.currencyCode ?? PROJECT_META_FIELD_DEFAULT_CURRENCY }
              : {}),
            ...(item.fieldType === 'select' && item.optionsJson
              ? { optionsJson: item.optionsJson.map((o) => ({ ...o })) }
              : {}),
            idempotencyKey: crypto.randomUUID(),
          },
        });
        createdKeys.add(item.key);
      }
      if (!mountedRef.current || !guardSameOrgEpoch(ctx.originOrg, activeSlugRef, ctx.originEpoch)) {
        return;
      }
      if (createdKeys.size > 0) {
        toast(t('metaFields.vySchema.appliedToast', { count: String(createdKeys.size) }), 'success');
        setVySchemaResult(null);
        setSelectedVyKeys([]);
      }
    } catch {
      if (createdKeys.size > 0 && mountedRef.current && guardSameOrgEpoch(ctx.originOrg, activeSlugRef, ctx.originEpoch)) {
        setVySchemaResult((prev) =>
          prev
            ? { ...prev, suggestions: prev.suggestions.filter((s) => !createdKeys.has(s.key)) }
            : null,
        );
        setSelectedVyKeys((prev) => prev.filter((k) => !createdKeys.has(k)));
      }
      // Mutation error surfaces via createField.error.
    } finally {
      if (mountedRef.current) {
        setApplyingVySchema(false);
      }
      await invalidateForContext(ctx);
    }
  };

  const handleReorder = (index: number, direction: 'up' | 'down') => {
    if (!canManage || reorderFields.isPending) return;
    const nextIds = reorderMetaFieldIds(
      activeFields.map((f) => f.id),
      index,
      direction,
    );
    if (!nextIds) return;
    setFormError(null);
    resetMutationErrors();
    reorderFields.mutate({
      ctx: captureContext(),
      payload: {
        fieldIds: nextIds,
        idempotencyKey: crypto.randomUUID(),
      },
    });
  };

  const handleCreate = (e: FormEvent) => {
    e.preventDefault();
    if (!canManage || atLimit || createField.isPending) return;
    const trimmed = label.trim();
    if (!trimmed) return;
    if (fieldType === 'select' && options.length === 0) {
      setFormError(t('metaFields.optionsRequiredError'));
      return;
    }
    const normalizedCurrency = currencyCode.trim().toUpperCase();
    const resolvedCurrency = PROJECT_META_FIELD_CURRENCY_PATTERN.test(normalizedCurrency)
      ? normalizedCurrency
      : PROJECT_META_FIELD_DEFAULT_CURRENCY;

    setFormError(null);
    resetMutationErrors();
    createField.mutate({
      ctx: captureContext(),
      payload: {
        label: trimmed,
        fieldType,
        ...(fieldType === 'money' ? { currencyCode: resolvedCurrency } : {}),
        ...(fieldType === 'select' ? { optionsJson: options } : {}),
        idempotencyKey: crypto.randomUUID(),
      },
    });
  };

  const startEdit = (field: ProjectMetaField) => {
    setEditingId(field.id);
    setEditLabel(field.label);
    setEditOptions(
      (field.optionsJson ?? []).map((o) => ({
        key: o.key,
        label: o.label,
        colorToken: o.colorToken,
      })),
    );
    setFormError(null);
  };

  const handleSaveEdit = (field: ProjectMetaField) => {
    if (!canManage || updateField.isPending) return;
    const trimmed = editLabel.trim();
    if (!trimmed) return;
    if (field.fieldType === 'select' && editOptions.length === 0) {
      setFormError(t('metaFields.optionsRequiredError'));
      return;
    }
    setFormError(null);
    resetMutationErrors();
    updateField.mutate({
      ctx: captureContext(),
      payload: {
        fieldId: field.id,
        label: trimmed,
        ...(field.fieldType === 'select' ? { optionsJson: editOptions } : {}),
        idempotencyKey: crypto.randomUUID(),
      },
    });
  };

  const mutationError =
    createField.error ??
    updateField.error ??
    archiveField.error ??
    reorderFields.error ??
    suggestSchema.error ??
    listQuery.error;

  const packButtonLabel =
    packPlan.missingCount === 0
      ? t('metaFields.pack.alreadyInstalledBtn')
      : packPlan.toCreate.length === 0
        ? t('metaFields.pack.capReachedBtn')
        : t('metaFields.pack.applyBtn', { count: String(packPlan.toCreate.length) });

  const remainingSlots = Math.max(0, maxFields - activeCount);
  const selectedVyApplyCount = Math.min(selectedVyKeys.length, remainingSlots);
  const busyMutating = listQuery.isPending || installingPack || applyingVySchema || createField.isPending;

  return (
    <>
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent
          closeLabel={tc('close')}
          className="max-h-[90vh] overflow-y-auto sm:max-w-xl"
          data-testid="project-meta-fields-dialog"
        >
          <DialogHeader>
            <DialogTitle className="flex flex-wrap items-center justify-between gap-2 pr-6">
              <span>{t('metaFields.dialogTitle')}</span>
              <Badge variant="outline" className="tabular-nums" data-testid="meta-fields-cap-badge">
                {t('metaFields.capBadge', { count: String(activeCount), max: String(maxFields) })}
              </Badge>
            </DialogTitle>
            <DialogDescription>{t('metaFields.dialogDesc')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            {!listQuery.isPending && !canManage && (
              <Alert data-testid="meta-fields-readonly-alert">
                <AlertDescription className="text-xs">{t('metaFields.readOnlyNotice')}</AlertDescription>
              </Alert>
            )}

            {formError && <ErrorText>{formError}</ErrorText>}
            {mutationError && <ErrorText>{apiModule.errorMessage(mutationError)}</ErrorText>}

            {canManage && (
              <section
                className="space-y-2.5 rounded-lg border border-border bg-muted/15 p-3"
                data-testid="meta-fields-vn-pack-section"
              >
                <div className="space-y-0.5">
                  <p className="text-xs font-semibold text-foreground">{t('metaFields.pack.title')}</p>
                  <p className="text-xs leading-relaxed text-muted-foreground">{t('metaFields.pack.desc')}</p>
                </div>
                <Button
                  type="button"
                  variant={packPlan.toCreate.length > 0 ? 'outline' : 'ghost'}
                  size="sm"
                  disabled={busyMutating || packPlan.toCreate.length === 0}
                  loading={installingPack}
                  onClick={() => void handleInstallPack()}
                  data-testid="meta-fields-vn-pack-apply"
                  className="min-h-11 w-full justify-center text-xs md:min-h-9"
                >
                  {packButtonLabel}
                </Button>
              </section>
            )}

            {canManage && (
              <section
                className="space-y-2.5 rounded-lg border border-border bg-muted/15 p-3"
                data-testid="meta-fields-vy-schema-section"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-foreground">
                    {t('metaFields.vySchema.heading', { gm: gmName })}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={listQuery.isPending || atLimit || suggestSchema.isPending || busyMutating}
                    loading={suggestSchema.isPending}
                    onClick={() => {
                      setFormError(null);
                      resetMutationErrors();
                      suggestSchema.mutate({
                        ctx: captureContext(),
                        locale: locale === 'en' ? 'en' : 'vi',
                      });
                    }}
                    data-testid="meta-fields-vy-suggest-btn"
                    className="min-h-11 text-xs md:min-h-8"
                  >
                    <ProjectIcon name="sparkles" className="size-3.5" />
                    {suggestSchema.isPending
                      ? t('metaFields.vySchema.askingBtn')
                      : t('metaFields.vySchema.askBtn', { gm: gmName })}
                  </Button>
                </div>

                {vySchemaResult && (
                  <ProposalSurface
                    proposed
                    className="space-y-3"
                    data-testid="meta-fields-vy-proposal-surface"
                  >
                    <CoworkerAttribution
                      coworker="gm"
                      title={t('metaFields.vySchema.heading', { gm: gmName })}
                      titleAs="h3"
                      badgeLabel={
                        vySchemaResult.mode === 'ai'
                          ? t('metaFields.vySchema.badgeAi')
                          : t('metaFields.vySchema.badgeDeterministic')
                      }
                      badgeVariant={vySchemaResult.mode === 'ai' ? 'proposal' : 'secondary'}
                      badgeTestId="meta-fields-vy-mode-badge"
                      source={vySchemaResult.reason ?? null}
                      sourceTestId="meta-fields-vy-reason"
                      aside={
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={applyingVySchema}
                          onClick={() => {
                            setVySchemaResult(null);
                            setSelectedVyKeys([]);
                          }}
                          data-testid="meta-fields-vy-dismiss-btn"
                          className="min-h-11 px-2 text-xs md:min-h-7"
                        >
                          {t('metaFields.vySchema.dismissBtn')}
                        </Button>
                      }
                    />

                    {vySchemaResult.suggestions.length === 0 ? (
                      <p className="text-xs text-muted-foreground" data-testid="meta-fields-vy-empty">
                        {t('metaFields.vySchema.empty')}
                      </p>
                    ) : (
                      <>
                        <ul className="space-y-1.5" data-testid="meta-fields-vy-suggestions-list">
                          {vySchemaResult.suggestions.map((item: ProjectMetaFieldAiSchemaSuggestion) => {
                            const checked = selectedVyKeys.includes(item.key);
                            const atSelectionCap = !checked && selectedVyKeys.length >= remainingSlots;
                            return (
                              <li
                                key={item.key}
                                className="rounded-md border border-border bg-card p-2.5"
                                data-testid={`meta-fields-vy-suggestion-${item.key}`}
                              >
                                <label className="flex min-h-11 cursor-pointer items-start gap-2.5 md:min-h-0">
                                  <Checkbox
                                    checked={checked}
                                    disabled={applyingVySchema || atSelectionCap}
                                    data-testid={`meta-fields-vy-checkbox-${item.key}`}
                                    onCheckedChange={(next) => {
                                      setSelectedVyKeys((prev) =>
                                        next === true
                                          ? prev.length < remainingSlots
                                            ? [...new Set([...prev, item.key])]
                                            : prev
                                          : prev.filter((k) => k !== item.key),
                                      );
                                    }}
                                    className="mt-0.5"
                                  />
                                  <div className="min-w-0 flex-1 space-y-1">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <span className="text-xs font-medium text-foreground">{item.label}</span>
                                      <Badge variant="outline" className="text-xs">
                                        {t(`metaFields.types.${item.fieldType}`)}
                                      </Badge>
                                      {item.fieldType === 'money' && (
                                        <Badge variant="secondary" className="text-xs">
                                          {item.currencyCode ?? PROJECT_META_FIELD_DEFAULT_CURRENCY}
                                        </Badge>
                                      )}
                                    </div>
                                    <p className="text-xs text-muted-foreground">{item.reason}</p>
                                    {item.optionsJson && item.optionsJson.length > 0 && (
                                      <div className="flex flex-wrap gap-1 pt-0.5">
                                        {item.optionsJson.map((opt) => (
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
                            disabled={atLimit || selectedVyApplyCount === 0 || busyMutating}
                            loading={applyingVySchema}
                            onClick={() => void handleApplyVySchema()}
                            data-testid="meta-fields-vy-apply-btn"
                            className="min-h-11 text-xs md:min-h-8"
                          >
                            {applyingVySchema
                              ? t('metaFields.vySchema.applyingBtn')
                              : t('metaFields.vySchema.applyBtn', { count: String(selectedVyApplyCount) })}
                          </Button>
                        </div>
                      </>
                    )}
                  </ProposalSurface>
                )}
              </section>
            )}

            {canManage && (
              <form
                id={formId}
                onSubmit={handleCreate}
                className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
                data-testid="meta-field-create-form"
              >
                {atLimit && (
                  <Alert data-testid="meta-fields-cap-alert">
                    <AlertDescription className="text-xs">{t('metaFields.capHint')}</AlertDescription>
                  </Alert>
                )}
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor={`${formId}-label`}>{t('metaFields.labelLabel')}</Label>
                    <Input
                      id={`${formId}-label`}
                      maxLength={PROJECT_META_FIELD_LABEL_MAX}
                      disabled={atLimit || busyMutating}
                      placeholder={t('metaFields.labelPlaceholder')}
                      value={label}
                      onChange={(e) => setLabel(e.target.value)}
                      data-testid="meta-field-create-label"
                      className="max-md:min-h-11"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${formId}-type`}>{t('metaFields.typeLabel')}</Label>
                    <NativeSelect
                      id={`${formId}-type`}
                      disabled={atLimit || busyMutating}
                      value={fieldType}
                      onChange={(e) => {
                        setFieldType(e.target.value as ProjectMetaFieldType);
                        setFormError(null);
                      }}
                      data-testid="meta-field-create-type"
                      className="w-full max-md:[&>select]:min-h-11"
                    >
                      {PROJECT_META_FIELD_TYPES.map((ft) => (
                        <NativeSelectOption key={ft} value={ft}>
                          {t(`metaFields.types.${ft}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                </div>

                {fieldType === 'money' && (
                  <div className="space-y-1.5 sm:max-w-44">
                    <Label htmlFor={`${formId}-currency`}>{t('metaFields.currencyLabel')}</Label>
                    <NativeSelect
                      id={`${formId}-currency`}
                      disabled={atLimit || busyMutating}
                      value={currencyCode}
                      onChange={(e) => setCurrencyCode(e.target.value)}
                      data-testid="meta-field-create-currency"
                      className="w-full max-md:[&>select]:min-h-11"
                    >
                      {META_FIELD_CURRENCIES.map((code) => (
                        <NativeSelectOption key={code} value={code}>
                          {code}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                )}

                {fieldType === 'select' && (
                  <MetaOptionsEditor
                    options={options}
                    onChange={setOptions}
                    disabled={atLimit || busyMutating}
                  />
                )}

                <Button
                  type="submit"
                  size="sm"
                  disabled={atLimit || !label.trim() || busyMutating}
                  loading={createField.isPending}
                  data-testid="meta-field-create-submit"
                  className="min-h-11 md:min-h-9"
                >
                  {t('metaFields.createBtn')}
                </Button>
              </form>
            )}

            {activeFields.length === 0 ? (
              <p className="text-xs text-muted-foreground" data-testid="meta-fields-empty">
                {t('metaFields.empty')}
              </p>
            ) : (
              <ul
                className="divide-y divide-border rounded-lg border border-border bg-card"
                data-testid="meta-fields-active-list"
              >
                {activeFields.map((field, idx) => {
                  const editing = editingId === field.id;
                  return (
                    <li
                      key={field.id}
                      data-testid={`meta-field-row-${field.id}`}
                      className="space-y-2 p-3"
                    >
                      {editing ? (
                        <div className="space-y-2.5">
                          <div className="space-y-1.5">
                            <Label htmlFor={`mf-edit-label-${field.id}`}>{t('metaFields.labelLabel')}</Label>
                            <Input
                              id={`mf-edit-label-${field.id}`}
                              maxLength={PROJECT_META_FIELD_LABEL_MAX}
                              value={editLabel}
                              onChange={(e) => setEditLabel(e.target.value)}
                              data-testid={`meta-field-edit-label-${field.id}`}
                              className="max-md:min-h-11"
                            />
                          </div>
                          {field.fieldType === 'money' && field.currencyCode && (
                            <p className="text-xs text-muted-foreground">
                              {`${t('metaFields.currencyLabel')}: ${field.currencyCode}`}
                            </p>
                          )}
                          {field.fieldType === 'select' && (
                            <MetaOptionsEditor
                              options={editOptions}
                              onChange={setEditOptions}
                              disabled={updateField.isPending}
                            />
                          )}
                          <div className="flex flex-wrap gap-2">
                            <Button
                              type="button"
                              size="sm"
                              disabled={!editLabel.trim() || updateField.isPending}
                              loading={updateField.isPending}
                              onClick={() => handleSaveEdit(field)}
                              data-testid={`meta-field-edit-save-${field.id}`}
                              className="min-h-11 md:min-h-8"
                            >
                              {t('metaFields.saveBtn')}
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => {
                                setEditingId(null);
                                setFormError(null);
                                resetMutationErrors();
                              }}
                              data-testid={`meta-field-edit-cancel-${field.id}`}
                              className="min-h-11 md:min-h-8"
                            >
                              {t('metaFields.cancelBtn')}
                            </Button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="break-words text-sm font-medium text-foreground">
                                {field.label}
                              </span>
                              <Badge variant="outline" className="text-xs">
                                {t(`metaFields.types.${field.fieldType}`)}
                              </Badge>
                              {field.fieldType === 'money' && field.currencyCode && (
                                <Badge variant="secondary" className="text-xs">
                                  {field.currencyCode}
                                </Badge>
                              )}
                              <span className="font-mono text-xs text-muted-foreground">{field.key}</span>
                            </div>
                            {field.fieldType === 'select' && (field.optionsJson?.length ?? 0) > 0 && (
                              <div className="flex flex-wrap gap-1">
                                {(field.optionsJson ?? []).map((opt) => (
                                  <Badge key={opt.key} variant="outline" className="gap-1 text-xs">
                                    <span
                                      className={`size-1.5 shrink-0 rounded-full ${PROJECT_LABEL_SWATCH[opt.colorToken]}`}
                                      aria-hidden="true"
                                    />
                                    <span>{opt.label}</span>
                                  </Badge>
                                ))}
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
                                    aria-label={t('metaFields.moveUpAria', { name: field.label })}
                                    onClick={() => handleReorder(idx, 'up')}
                                    data-testid={`meta-field-move-up-${field.id}`}
                                    className="min-h-11 min-w-11 md:min-h-8 md:min-w-8"
                                  >
                                    <ProjectIcon name="arrowUp" className="size-3.5" />
                                  </Button>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-sm"
                                    disabled={idx === activeFields.length - 1 || reorderFields.isPending}
                                    aria-label={t('metaFields.moveDownAria', { name: field.label })}
                                    onClick={() => handleReorder(idx, 'down')}
                                    data-testid={`meta-field-move-down-${field.id}`}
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
                                data-testid={`meta-field-edit-${field.id}`}
                                className="min-h-11 md:min-h-8"
                              >
                                {t('metaFields.editBtn')}
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => setArchiveTarget(field)}
                                data-testid={`meta-field-archive-${field.id}`}
                                className="min-h-11 text-destructive hover:text-destructive md:min-h-8"
                              >
                                {t('metaFields.archiveBtn')}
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
                  data-testid="meta-fields-show-archived"
                  className="min-h-11 px-2 text-xs text-muted-foreground md:min-h-8"
                >
                  {t('metaFields.showArchivedToggle', { count: String(archivedFields.length) })}
                </Button>
                {showArchived && (
                  <ul className="divide-y divide-border rounded-lg border border-border bg-muted/20">
                    {archivedFields.map((field) => (
                      <li key={field.id} className="flex items-center justify-between gap-2 p-2.5">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="truncate text-xs font-medium text-muted-foreground">
                            {field.label}
                          </span>
                          <Badge variant="outline" className="text-xs">
                            {t('metaFields.archivedBadge')}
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
                                ctx: captureContext(),
                                payload: {
                                  fieldId: field.id,
                                  unarchive: true,
                                  idempotencyKey: crypto.randomUUID(),
                                },
                              })
                            }
                            data-testid={`meta-field-restore-${field.id}`}
                            className="min-h-11 md:min-h-8"
                          >
                            {t('metaFields.restoreBtn')}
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
          title={t('metaFields.archiveConfirmTitle', { name: archiveTarget.label })}
          description={t('metaFields.archiveConfirmDesc')}
          confirm={t('metaFields.archiveBtn')}
          onConfirm={() =>
            archiveField.mutate({
              ctx: captureContext(),
              payload: {
                fieldId: archiveTarget.id,
                idempotencyKey: crypto.randomUUID(),
              },
            })
          }
        />
      )}
    </>
  );
}

export function ProjectMetaFieldTypedControl({
  idPrefix,
  field,
  draft,
  onChange,
  disabled = false,
  errorKind = null,
}: {
  idPrefix: string;
  field: ProjectMetaField;
  draft: MetaFieldInputDraft;
  onChange: (next: MetaFieldInputDraft) => void;
  disabled?: boolean | undefined;
  errorKind?: MetaFieldDraftErrorKind | undefined;
}) {
  const t = useTranslations('projects');
  const f = useFormat();
  const inputId = `${idPrefix}-mf-${field.id}`;

  const currencyChoices: string[] = META_FIELD_CURRENCIES.includes(
    draft.valueCurrency as (typeof META_FIELD_CURRENCIES)[number],
  )
    ? [...META_FIELD_CURRENCIES]
    : [draft.valueCurrency || PROJECT_META_FIELD_DEFAULT_CURRENCY, ...META_FIELD_CURRENCIES];

  const staleOptionKey =
    field.fieldType === 'select' &&
    draft.valueOption !== '' &&
    !(field.optionsJson ?? []).some((opt) => opt.key === draft.valueOption);

  let moneyPreview: string | null = null;
  if (field.fieldType === 'money') {
    const trimmed = draft.valueMoney.trim();
    if (trimmed && errorKind !== 'decimal') {
      try {
        moneyPreview = f.money(toMoney(money(trimmed)), draft.valueCurrency || field.currencyCode || PROJECT_META_FIELD_DEFAULT_CURRENCY);
      } catch {
        moneyPreview = null;
      }
    }
  }

  return (
    <div className="space-y-1.5" data-testid={`project-meta-field-control-${field.id}`}>
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={inputId}>{field.label}</Label>
        {field.fieldType === 'money' && (
          <span className="text-xs text-muted-foreground">
            {draft.valueCurrency || field.currencyCode || PROJECT_META_FIELD_DEFAULT_CURRENCY}
          </span>
        )}
      </div>

      {field.fieldType === 'text' && (
        <>
          <Input
            id={inputId}
            type="text"
            maxLength={PROJECT_META_FIELD_TEXT_MAX}
            disabled={disabled}
            aria-invalid={errorKind === 'text' || undefined}
            value={draft.valueText}
            onChange={(e) => onChange({ ...draft, valueText: e.target.value })}
            data-testid={`project-meta-field-input-${field.id}`}
            className="max-md:min-h-11"
          />
          {errorKind === 'text' && (
            <ErrorText>{t('metaFields.textInvalid', { max: String(PROJECT_META_FIELD_TEXT_MAX) })}</ErrorText>
          )}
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
            aria-invalid={errorKind === 'decimal' || undefined}
            value={draft.valueNumber}
            onChange={(e) => onChange({ ...draft, valueNumber: e.target.value })}
            data-testid={`project-meta-field-input-${field.id}`}
            className="tabular-nums max-md:min-h-11"
          />
          {errorKind === 'decimal' && <ErrorText>{t('metaFields.decimalInvalid')}</ErrorText>}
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
              aria-invalid={errorKind === 'decimal' || undefined}
              value={draft.valueMoney}
              onChange={(e) => onChange({ ...draft, valueMoney: e.target.value })}
              data-testid={`project-meta-field-input-${field.id}`}
              className="min-w-32 flex-1 tabular-nums max-md:min-h-11"
            />
            <NativeSelect
              aria-label={t('metaFields.valueCurrencyLabel')}
              disabled={disabled}
              value={draft.valueCurrency || field.currencyCode || PROJECT_META_FIELD_DEFAULT_CURRENCY}
              onChange={(e) => onChange({ ...draft, valueCurrency: e.target.value })}
              data-testid={`project-meta-field-currency-${field.id}`}
              className="w-24 max-md:[&>select]:min-h-11"
            >
              {currencyChoices.map((code) => (
                <NativeSelectOption key={code} value={code}>
                  {code}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          {moneyPreview && (
            <p
              className="text-xs tabular-nums text-muted-foreground"
              data-testid={`project-meta-field-preview-${field.id}`}
            >
              {moneyPreview}
            </p>
          )}
          {errorKind === 'decimal' && <ErrorText>{t('metaFields.decimalInvalid')}</ErrorText>}
        </>
      )}

      {field.fieldType === 'date' && (
        <>
          <DateInput
            id={inputId}
            aria-label={field.label}
            disabled={disabled}
            aria-invalid={errorKind === 'date' || undefined}
            value={draft.valueDate}
            onChange={(nextDate) => onChange({ ...draft, valueDate: nextDate })}
            data-testid={`project-meta-field-input-${field.id}`}
          />
          {errorKind === 'date' && <ErrorText>{t('metaFields.dateInvalid')}</ErrorText>}
        </>
      )}

      {field.fieldType === 'select' && (
        <NativeSelect
          id={inputId}
          disabled={disabled}
          value={draft.valueOption}
          onChange={(e) => onChange({ ...draft, valueOption: e.target.value })}
          data-testid={`project-meta-field-input-${field.id}`}
          className="w-full max-md:[&>select]:min-h-11"
        >
          <NativeSelectOption value="">{t('metaFields.emptyValue')}</NativeSelectOption>
          {(field.optionsJson ?? []).map((opt: ProjectMetaFieldOption) => (
            <NativeSelectOption key={opt.key} value={opt.key}>
              {opt.label}
            </NativeSelectOption>
          ))}
          {staleOptionKey && (
            <NativeSelectOption value={draft.valueOption}>{draft.valueOption}</NativeSelectOption>
          )}
        </NativeSelect>
      )}
    </div>
  );
}
