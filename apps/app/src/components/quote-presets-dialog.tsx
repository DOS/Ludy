// SPDX-License-Identifier: AGPL-3.0-only
// Reusable CRM quote item presets UI (#9084, docs/plan/crm-quotes.md sections 2 and 10):
// - QuotePresetPicker: 1-click quick-insert inside QuoteEditor without leaving the draft.
// - QuotePresetsDialog: create, edit, filter, archive, and restore presets inside CRM with zero Finance inventory setup.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  QUOTE_DESCRIPTION_MAX,
  QUOTE_PRESET_NAME_MAX,
  QUOTE_PRESET_PAGE_SIZE,
  QUOTE_UNIT_MAX,
  REORDER_CYCLE_MAX_DAYS,
  REORDER_CYCLE_MIN_DAYS,
  REORDER_CYCLE_PRESETS,
  type QuotePreset,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { cn } from '@ludy/ui/lib/utils';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { formatMoney } from '../lib/format.ts';
import { Empty, ErrorText, Field, RowsSkeleton } from './ui.tsx';

const VAT_RATES = ['0%', '5%', '8%', '10%', 'KCT', 'KKKNT'] as const;

const refreshPresets = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.crm.quotes.presets.key() });
};

function normalizeDecimalInput(raw: string): string {
  return raw.trim().replace(',', '.');
}

function isPositiveDecimal(raw: string): boolean {
  const normalized = normalizeDecimalInput(raw);
  if (!/^\d{1,16}(\.\d{1,8})?$/.test(normalized)) return false;
  try {
    return money(normalized).greaterThan(0);
  } catch {
    return false;
  }
}

export function QuotePresetPicker({
  room,
  canEdit,
  currency = 'VND',
  onInsert,
  onOpenManage,
}: {
  room: number;
  canEdit: boolean;
  currency?: string | undefined;
  onInsert: (preset: QuotePreset) => void;
  onOpenManage: () => void;
}) {
  const t = useTranslations('quotes.presets');
  const { locale } = useLocaleSetting();
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const trimmedSearch = search.trim();
  const presets = useQuery(
    orpc.crm.quotes.presets.list.queryOptions({
      input: {
        includeArchived: false,
        ...(trimmedSearch ? { q: trimmedSearch } : {}),
        limit: QUOTE_PRESET_PAGE_SIZE + 1,
        offset: page * QUOTE_PRESET_PAGE_SIZE,
      },
    }),
  );
  const rawList = presets.data ?? [];
  const hasMore = rawList.length > QUOTE_PRESET_PAGE_SIZE;
  const items = hasMore ? rawList.slice(0, QUOTE_PRESET_PAGE_SIZE) : rawList;
  const hasActiveFilter = trimmedSearch !== '' || page > 0;
  const showControls = items.length > 0 || hasActiveFilter;

  const handleSelect = (presetId: string) => {
    const found = items.find((item) => item.id === presetId);
    if (!found) return;
    onInsert(found);
  };

  return (
    <div className="space-y-2 rounded-md border border-border bg-muted/40 p-3" data-testid="quote-preset-picker">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-2">
          {showControls ? (
            <>
              <Input
                type="search"
                value={search}
                maxLength={100}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(0);
                }}
                placeholder={t('searchPlaceholder')}
                aria-label={t('searchPlaceholder')}
                className="w-full min-h-11 md:min-h-8"
                data-testid="quote-preset-picker-search"
              />
              {items.length > 0 ? (
                <Field label={t('pickLabel')}>
                  {(c) => (
                    <NativeSelect
                      {...c}
                      className="w-full min-h-11 md:min-h-8"
                      value=""
                      disabled={room <= 0}
                      onChange={(e) => {
                        if (e.target.value) handleSelect(e.target.value);
                      }}
                      data-testid="quote-preset-select"
                    >
                      <option value="">{t('pickPlaceholder')}</option>
                      {items.map((item) => (
                        <option key={item.id} value={item.id}>
                          {`${item.name} (${formatMoney(item.unitPrice, locale, currency)}${item.unit ? ` / ${item.unit}` : ''})`}
                        </option>
                      ))}
                    </NativeSelect>
                  )}
                </Field>
              ) : (
                <p className="text-xs text-subtle-foreground" data-testid="quote-preset-picker-empty-search">
                  {t('emptyList')}
                </p>
              )}
              {(page > 0 || hasMore) && (
                <div className="flex items-center justify-between gap-2 pt-1">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 md:min-h-8"
                    disabled={page === 0}
                    onClick={() => setPage((p) => Math.max(0, p - 1))}
                    data-testid="quote-preset-picker-prev"
                  >
                    {t('prevPage')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 md:min-h-8"
                    disabled={!hasMore}
                    onClick={() => setPage((p) => p + 1)}
                    data-testid="quote-preset-picker-next"
                  >
                    {t('nextPage')}
                  </Button>
                </div>
              )}
            </>
          ) : (
            <p className="text-xs text-subtle-foreground">{t('pickEmpty')}</p>
          )}
        </div>
        {canEdit && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 md:min-h-8"
            onClick={onOpenManage}
            data-testid="quote-presets-manage-open"
          >
            {t('manage')}
          </Button>
        )}
      </div>
      {presets.error && <ErrorText>{errorMessage(presets.error)}</ErrorText>}
    </div>
  );
}

export function QuotePresetsDialog({
  open,
  onOpenChange,
  canEdit,
  currency = 'VND',
  defaultVat = '10%',
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canEdit: boolean;
  currency?: string | undefined;
  defaultVat?: string | undefined;
}) {
  const t = useTranslations('quotes.presets');
  const { locale } = useLocaleSetting();
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const trimmedSearch = search.trim();
  const presets = useQuery({
    ...orpc.crm.quotes.presets.list.queryOptions({
      input: {
        includeArchived: true,
        ...(trimmedSearch ? { q: trimmedSearch } : {}),
        limit: QUOTE_PRESET_PAGE_SIZE + 1,
        offset: page * QUOTE_PRESET_PAGE_SIZE,
      },
    }),
    enabled: open,
  });
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [unit, setUnit] = useState('');
  const [unitPrice, setUnitPrice] = useState('');
  const [vatRate, setVatRate] = useState(defaultVat);
  const [reorderCycleDays, setReorderCycleDays] = useState('');
  const [validationError, setValidationError] = useState(false);
  const [pendingArchiveIds, setPendingArchiveIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!formOpen && !editingId) {
      setVatRate(defaultVat);
    }
  }, [defaultVat, editingId, formOpen]);

  const resetForm = () => {
    setEditingId(null);
    setFormOpen(false);
    setName('');
    setDescription('');
    setUnit('');
    setUnitPrice('');
    setVatRate(defaultVat);
    setReorderCycleDays('');
    setValidationError(false);
  };

  const startCreate = () => {
    setEditingId(null);
    setName('');
    setDescription('');
    setUnit('');
    setUnitPrice('');
    setVatRate(defaultVat);
    setReorderCycleDays('');
    setValidationError(false);
    setFormOpen(true);
  };

  const startEdit = (preset: QuotePreset) => {
    setEditingId(preset.id);
    setName(preset.name);
    setDescription(preset.description);
    setUnit(preset.unit ?? '');
    setUnitPrice(preset.unitPrice);
    setVatRate(preset.vatRate);
    setReorderCycleDays(preset.reorderCycleDays != null ? String(preset.reorderCycleDays) : '');
    setValidationError(false);
    setFormOpen(true);
  };

  const createPreset = useMutation({
    mutationFn: (input: { name: string; description: string; unit: string | null; unitPrice: string; vatRate: string; reorderCycleDays: number | null }) =>
      client.crm.quotes.presets.create(input),
    onSuccess: () => {
      refreshPresets();
      void queryClient.invalidateQueries({ queryKey: orpc.crm.lifecycle.dueList.key() });
      resetForm();
    },
  });

  const updatePreset = useMutation({
    mutationFn: (input: { presetId: string; name: string; description: string; unit: string | null; unitPrice: string; vatRate: string; reorderCycleDays: number | null }) =>
      client.crm.quotes.presets.update(input),
    onSuccess: () => {
      refreshPresets();
      void queryClient.invalidateQueries({ queryKey: orpc.crm.lifecycle.dueList.key() });
      resetForm();
    },
  });

  const archivePreset = useMutation({
    mutationFn: (input: { presetId: string; active: boolean }) => client.crm.quotes.presets.archive(input),
    onMutate: async (input) => {
      setPendingArchiveIds((prev) => ({ ...prev, [input.presetId]: true }));
      await queryClient.cancelQueries({ queryKey: orpc.crm.quotes.presets.key() });
      const snapshots = queryClient.getQueriesData<QuotePreset[]>({ queryKey: orpc.crm.quotes.presets.key() });
      for (const [key, data] of snapshots) {
        if (!Array.isArray(data)) continue;
        const tail = key.at(-1) as { includeArchived?: boolean; input?: { includeArchived?: boolean } } | undefined;
        const includeArchived = tail?.input?.includeArchived ?? tail?.includeArchived;
        if (includeArchived === false && !input.active) {
          queryClient.setQueryData<QuotePreset[]>(
            key,
            data.filter((item) => item.id !== input.presetId),
          );
        } else {
          queryClient.setQueryData<QuotePreset[]>(
            key,
            data.map((item) => (item.id === input.presetId ? { ...item, active: input.active } : item)),
          );
        }
      }
      return { snapshots };
    },
    onError: (_err, _input, context) => {
      for (const [key, data] of context?.snapshots ?? []) {
        queryClient.setQueryData(key, data);
      }
    },
    onSettled: (_data, _err, input) => {
      setPendingArchiveIds((prev) => {
        if (!prev[input.presetId]) return prev;
        const next = { ...prev };
        delete next[input.presetId];
        return next;
      });
      refreshPresets();
    },
  });

  const rawList = presets.data ?? [];
  const hasMore = rawList.length > QUOTE_PRESET_PAGE_SIZE;
  const shownPresets = rawList.slice(0, QUOTE_PRESET_PAGE_SIZE);

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const cleanName = name.trim();
    const cleanDesc = description.trim();
    const cycleTrimmed = reorderCycleDays.trim();
    let parsedCycle: number | null = null;
    if (cycleTrimmed !== '') {
      const n = Number(cycleTrimmed);
      if (!Number.isInteger(n) || n < REORDER_CYCLE_MIN_DAYS || n > REORDER_CYCLE_MAX_DAYS) {
        setValidationError(true);
        return;
      }
      parsedCycle = n;
    }
    if (!cleanName || !cleanDesc || !isPositiveDecimal(unitPrice)) {
      setValidationError(true);
      return;
    }
    setValidationError(false);
    const payload = {
      name: cleanName,
      description: cleanDesc,
      unit: unit.trim() || null,
      unitPrice: normalizeDecimalInput(unitPrice),
      vatRate,
      reorderCycleDays: parsedCycle,
    };
    if (editingId) {
      updatePreset.mutate({ presetId: editingId, ...payload });
    } else {
      createPreset.mutate(payload);
    }
  };

  const saving = createPreset.isPending || updatePreset.isPending;
  const mutationError = createPreset.error ?? updatePreset.error ?? archivePreset.error;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl" closeLabel={t('close')} data-testid="quote-presets-dialog">
        <DialogHeader>
          <DialogTitle>{t('dialogTitle')}</DialogTitle>
          <DialogDescription>{t('dialogHint')}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              aria-label={t('searchPlaceholder')}
              placeholder={t('searchPlaceholder')}
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(0);
              }}
              className="min-w-44 flex-1"
            />
            {canEdit && !formOpen && (
              <Button type="button" size="sm" className="min-h-11 md:min-h-8" onClick={startCreate} data-testid="quote-preset-new">
                {t('newButton')}
              </Button>
            )}
          </div>

          {canEdit && formOpen && (
            <form onSubmit={handleSubmit} className="space-y-3 rounded-lg border border-border bg-muted/30 p-3" data-testid="quote-preset-form">
              <h4 className="text-sm font-semibold">{editingId ? t('editTitle') : t('createTitle')}</h4>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={t('nameLabel')} className="sm:col-span-2">
                  {(c) => (
                    <Input
                      {...c}
                      maxLength={QUOTE_PRESET_NAME_MAX}
                      placeholder={t('namePlaceholder')}
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                    />
                  )}
                </Field>
                <Field label={t('descriptionLabel')} className="sm:col-span-2">
                  {(c) => (
                    <Input
                      {...c}
                      maxLength={QUOTE_DESCRIPTION_MAX}
                      placeholder={t('descriptionPlaceholder')}
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                    />
                  )}
                </Field>
                <Field label={t('unitLabel')}>
                  {(c) => (
                    <Input
                      {...c}
                      maxLength={QUOTE_UNIT_MAX}
                      placeholder={t('unitPlaceholder')}
                      value={unit}
                      onChange={(e) => setUnit(e.target.value)}
                    />
                  )}
                </Field>
                <Field label={t('unitPriceLabel')}>
                  {(c) => (
                    <Input
                      {...c}
                      inputMode="decimal"
                      value={unitPrice}
                      onChange={(e) => setUnitPrice(e.target.value)}
                    />
                  )}
                </Field>
                <Field label={t('vatLabel')}>
                  {(c) => (
                    <NativeSelect {...c} className="w-full" value={vatRate} onChange={(e) => setVatRate(e.target.value)}>
                      {(VAT_RATES as readonly string[]).includes(vatRate) ? null : <option value={vatRate}>{vatRate}</option>}
                      {VAT_RATES.map((rate) => (
                        <option key={rate} value={rate}>
                          {rate}
                        </option>
                      ))}
                    </NativeSelect>
                  )}
                </Field>
                <Field label={t('reorderCycleLabel')} className="sm:col-span-2">
                  {(c) => (
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {REORDER_CYCLE_PRESETS.map((days) => {
                          const selected = reorderCycleDays === String(days);
                          return (
                            <Button
                              key={days}
                              type="button"
                              size="xs"
                              variant={selected ? 'default' : 'outline'}
                              className="min-h-11 md:min-h-8"
                              aria-pressed={selected}
                              data-testid={`quote-preset-reorder-chip-${days}`}
                              onClick={() => setReorderCycleDays(selected ? '' : String(days))}
                            >
                              {t('reorderCycleChip', { days: String(days) })}
                            </Button>
                          );
                        })}
                        {reorderCycleDays !== '' && (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            className="min-h-11 md:min-h-8"
                            onClick={() => setReorderCycleDays('')}
                            data-testid="quote-preset-reorder-clear"
                          >
                            {t('reorderCycleClear')}
                          </Button>
                        )}
                      </div>
                      <Input
                        {...c}
                        className="min-h-11 md:min-h-8"
                        inputMode="numeric"
                        maxLength={3}
                        placeholder={t('reorderCyclePlaceholder', {
                          min: String(REORDER_CYCLE_MIN_DAYS),
                          max: String(REORDER_CYCLE_MAX_DAYS),
                        })}
                        value={reorderCycleDays}
                        onChange={(e) => setReorderCycleDays(e.target.value.replace(/\D/g, ''))}
                        data-testid="quote-preset-reorder-input"
                      />
                      <p className="text-xs text-muted-foreground">{t('reorderCycleHint')}</p>
                    </div>
                  )}
                </Field>
              </div>
              {validationError && <ErrorText>{t('invalidForm')}</ErrorText>}
              <div className="flex flex-wrap gap-2">
                <Button type="submit" size="sm" className="min-h-11 md:min-h-8" loading={saving}>
                  {editingId ? t('saveEdit') : t('saveCreate')}
                </Button>
                <Button type="button" size="sm" variant="ghost" className="min-h-11 md:min-h-8" onClick={resetForm}>
                  {t('cancelEdit')}
                </Button>
              </div>
            </form>
          )}

          {presets.error && <ErrorText>{errorMessage(presets.error)}</ErrorText>}
          {mutationError && <ErrorText>{errorMessage(mutationError)}</ErrorText>}

          {presets.isLoading ? (
            <RowsSkeleton rows={3} />
          ) : !presets.error && shownPresets.length === 0 ? (
            <Empty compact title={t('emptyList')} hint={!trimmedSearch ? t('pickEmpty') : undefined} />
          ) : shownPresets.length > 0 ? (
            <ul className="space-y-2" data-testid="quote-preset-list">
              {shownPresets.map((preset) => {
                const isArchiving = Boolean(pendingArchiveIds[preset.id]);
                return (
                  <li
                    key={preset.id}
                    data-pending={isArchiving ? 'true' : undefined}
                    className={cn(
                      'flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3 text-sm motion-safe:transition-[opacity,background-color] motion-safe:duration-150',
                      !preset.active && 'bg-muted/30',
                      isArchiving && 'opacity-70',
                    )}
                    data-testid="quote-preset-row"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium text-foreground">{preset.name}</span>
                        {preset.reorderCycleDays != null && (
                          <Badge variant="outline" data-testid="quote-preset-reorder-badge">
                            {t('reorderCycleBadge', { days: String(preset.reorderCycleDays) })}
                          </Badge>
                        )}
                        {!preset.active && <Badge variant="secondary">{t('archivedBadge')}</Badge>}
                      </div>
                      <p className="break-words text-xs text-muted-foreground">{preset.description}</p>
                      <p className="text-xs text-subtle-foreground tabular-nums">
                        {preset.unit
                          ? t('activeMeta', { unit: preset.unit, price: formatMoney(preset.unitPrice, locale, currency), vat: preset.vatRate })
                          : t('activeMetaNoUnit', { price: formatMoney(preset.unitPrice, locale, currency), vat: preset.vatRate })}
                      </p>
                    </div>
                    {canEdit && (
                      <div className="flex flex-wrap gap-1">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11 md:min-h-8"
                          onClick={() => startEdit(preset)}
                        >
                          {t('editAction')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="min-h-11 md:min-h-8"
                          loading={isArchiving}
                          disabled={archivePreset.isPending}
                          onClick={() => archivePreset.mutate({ presetId: preset.id, active: !preset.active })}
                        >
                          {preset.active ? t('archiveAction') : t('restoreAction')}
                        </Button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : null}
          {(page > 0 || hasMore) && (
            <div className="flex items-center justify-between gap-2 pt-1">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 md:min-h-8"
                disabled={page === 0}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
              >
                {t('prevPage')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 md:min-h-8"
                disabled={!hasMore}
                onClick={() => setPage((p) => p + 1)}
              >
                {t('nextPage')}
              </Button>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" className="min-h-11 md:min-h-8" onClick={() => onOpenChange(false)}>
            {t('close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
