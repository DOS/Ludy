// SPDX-License-Identifier: AGPL-3.0-only
// Built-in VN Smart Filter presets, author-only pinned Smart Filters strip, and Save/Edit modal
// for My Work (Wave 17C Slice 2, #8350, Refs #8339; ADR-0037).
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  TODO_FILTERS_MAX,
  TODO_FILTER_COLORS,
  TODO_FILTER_DUE_BUCKETS,
  TODO_FILTER_NAME_MAX,
  TODO_FILTER_PRIORITIES,
  TODO_FILTER_QUERY_MAX,
  TODO_FILTER_SCOPES,
  type TodoFilterColor,
  type TodoFilterCriteria,
  type TodoFilterDueBucket,
  type TodoFilterPriority,
  type TodoFilterScope,
  type TodoFilterSummary,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Popover, PopoverContent, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import {
  BUILTIN_SMART_FILTERS,
  SMART_FILTER_COLOR_DOT,
  type BuiltinSmartFilterId,
} from '../../lib/my-work-smart-filters.ts';
import { ErrorText } from '../ui.tsx';

export type ActiveSmartFilter =
  | { readonly kind: 'builtin'; readonly id: BuiltinSmartFilterId }
  | { readonly kind: 'saved'; readonly id: string }
  | null;

export interface SmartFilterFormValue {
  readonly name: string;
  readonly color: TodoFilterColor | null;
  readonly pinned: boolean;
  readonly criteria: TodoFilterCriteria;
}

export interface MyWorkSmartFiltersStripProps {
  readonly savedFilters: readonly TodoFilterSummary[];
  readonly activeFilter: ActiveSmartFilter;
  readonly onSelectFilter: (next: ActiveSmartFilter) => void;
  readonly writer: boolean;
  readonly onOpenCreateDialog: () => void;
  readonly onOpenEditDialog: (filter: TodoFilterSummary) => void;
  readonly onTogglePin?: ((filter: TodoFilterSummary) => void) | undefined;
  readonly pending?: boolean | undefined;
  readonly embedded?: boolean | undefined;
}

export function MyWorkSmartFiltersStrip({
  savedFilters,
  activeFilter,
  onSelectFilter,
  writer,
  onOpenCreateDialog,
  onOpenEditDialog,
  onTogglePin,
  pending = false,
  embedded = false,
}: MyWorkSmartFiltersStripProps) {
  const t = useTranslations('myWork.smartFilters');
  const pinnedSaved = savedFilters.filter((f) => f.pinned);
  const unpinnedSaved = savedFilters.filter((f) => !f.pinned);
  const inlineSaved = embedded ? savedFilters : pinnedSaved;
  const canCreate = writer && savedFilters.length < TODO_FILTERS_MAX;

  return (
    <div
      role="region"
      aria-label={t('stripLabel')}
      data-testid="my-work-smart-filters-strip"
      className={cn(embedded ? 'flex flex-col gap-1.5' : 'flex flex-wrap items-center gap-1.5')}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {BUILTIN_SMART_FILTERS.map((preset) => {
          const isActive = activeFilter?.kind === 'builtin' && activeFilter.id === preset.id;
          return (
            <Button
              key={preset.id}
              type="button"
              variant={isActive ? 'secondary' : 'outline'}
              size={embedded ? 'xs' : 'sm'}
              aria-pressed={isActive}
              data-testid={`smart-filter-preset-${preset.id}`}
              onClick={() => onSelectFilter(isActive ? null : { kind: 'builtin', id: preset.id })}
              className="gap-1.5 text-xs max-md:min-h-11"
            >
              <span className={cn('size-2 shrink-0 rounded-full', SMART_FILTER_COLOR_DOT[preset.color])} aria-hidden="true" />
              <span>{t(preset.labelKey)}</span>
            </Button>
          );
        })}

        {!embedded &&
          inlineSaved.map((filter) => {
            const isActive = activeFilter?.kind === 'saved' && activeFilter.id === filter.id;
            const dotClass = SMART_FILTER_COLOR_DOT[filter.color ?? 'blue'];
            return (
              <div key={filter.id} className="inline-flex items-center gap-0.5">
                <Button
                  type="button"
                  variant={isActive ? 'secondary' : 'outline'}
                  size="sm"
                  aria-pressed={isActive}
                  data-testid={`smart-filter-saved-${filter.id}`}
                  onClick={() => onSelectFilter(isActive ? null : { kind: 'saved', id: filter.id })}
                  className="gap-1.5 text-xs max-md:min-h-11"
                >
                  <span className={cn('size-2 shrink-0 rounded-full', dotClass)} aria-hidden="true" />
                  <span className="max-w-36 truncate">{filter.name}</span>
                </Button>
                {writer && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={pending}
                    aria-label={t('editFilter', { name: filter.name })}
                    data-testid={`smart-filter-edit-${filter.id}`}
                    onClick={() => onOpenEditDialog(filter)}
                    className="text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-11"
                  >
                    <ProjectIcon name="edit" className="size-3.5" />
                  </Button>
                )}
              </div>
            );
          })}
      </div>

      {embedded && inlineSaved.length > 0 && (
        <div className="space-y-1">
          {inlineSaved.map((filter) => {
            const isActive = activeFilter?.kind === 'saved' && activeFilter.id === filter.id;
            const dotClass = SMART_FILTER_COLOR_DOT[filter.color ?? 'slate'];
            return (
              <div key={filter.id} className="flex items-center justify-between gap-1">
                <Button
                  type="button"
                  variant={isActive ? 'secondary' : 'ghost'}
                  size="xs"
                  aria-pressed={isActive}
                  data-testid={`smart-filter-saved-${filter.id}`}
                  onClick={() => onSelectFilter(isActive ? null : { kind: 'saved', id: filter.id })}
                  className="min-w-0 flex-1 justify-start gap-2 text-xs max-md:min-h-11"
                >
                  <span className={cn('size-2 shrink-0 rounded-full', dotClass)} aria-hidden="true" />
                  <span className="truncate">{filter.name}</span>
                </Button>
                {writer && onTogglePin && (
                  <Button
                    type="button"
                    variant={filter.pinned ? 'secondary' : 'ghost'}
                    size="icon-xs"
                    disabled={pending}
                    aria-label={t('pinToggle', { name: filter.name })}
                    aria-pressed={filter.pinned}
                    data-testid={`smart-filter-pin-${filter.id}`}
                    onClick={() => onTogglePin(filter)}
                    className="text-muted-foreground max-md:min-h-11 max-md:min-w-11"
                  >
                    <ProjectIcon name="flag" className="size-3.5" />
                  </Button>
                )}
                {writer && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={pending}
                    aria-label={t('editFilter', { name: filter.name })}
                    data-testid={`smart-filter-edit-${filter.id}`}
                    onClick={() => onOpenEditDialog(filter)}
                    className="text-muted-foreground max-md:min-h-11 max-md:min-w-11"
                  >
                    <ProjectIcon name="edit" className="size-3.5" />
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {!embedded && unpinnedSaved.length > 0 && (
        <Popover>
          <PopoverTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="smart-filter-more-btn"
                className="text-xs text-muted-foreground max-md:min-h-11"
              />
            }
          >
            {t('moreSaved', { count: String(unpinnedSaved.length) })}
          </PopoverTrigger>
          <PopoverContent align="start" className="w-64 p-2">
            <div className="space-y-1">
              {unpinnedSaved.map((filter) => {
                const isActive = activeFilter?.kind === 'saved' && activeFilter.id === filter.id;
                const dotClass = SMART_FILTER_COLOR_DOT[filter.color ?? 'slate'];
                return (
                  <div key={filter.id} className="flex items-center justify-between gap-1">
                    <Button
                      type="button"
                      variant={isActive ? 'secondary' : 'ghost'}
                      size="sm"
                      aria-pressed={isActive}
                      data-testid={`smart-filter-saved-${filter.id}`}
                      onClick={() => onSelectFilter(isActive ? null : { kind: 'saved', id: filter.id })}
                      className="min-w-0 flex-1 justify-start gap-2 text-xs max-md:min-h-11"
                    >
                      <span className={cn('size-2 shrink-0 rounded-full', dotClass)} aria-hidden="true" />
                      <span className="truncate">{filter.name}</span>
                    </Button>
                    {writer && onTogglePin && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={pending}
                        aria-label={t('pinToggle', { name: filter.name })}
                        data-testid={`smart-filter-pin-${filter.id}`}
                        onClick={() => onTogglePin(filter)}
                        className="text-muted-foreground max-md:min-h-11 max-md:min-w-11"
                      >
                        <ProjectIcon name="flag" className="size-3.5" />
                      </Button>
                    )}
                    {writer && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={pending}
                        aria-label={t('editFilter', { name: filter.name })}
                        data-testid={`smart-filter-edit-${filter.id}`}
                        onClick={() => onOpenEditDialog(filter)}
                        className="text-muted-foreground max-md:min-h-11 max-md:min-w-11"
                      >
                        <ProjectIcon name="edit" className="size-3.5" />
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          </PopoverContent>
        </Popover>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        {canCreate && (
          <Button
            type="button"
            variant="ghost"
            size={embedded ? 'xs' : 'sm'}
            disabled={pending}
            data-testid="smart-filter-save-btn"
            onClick={onOpenCreateDialog}
            className="gap-1 text-xs text-muted-foreground hover:text-foreground max-md:min-h-11"
          >
            <span aria-hidden="true">+</span>
            <span>{t('saveButton')}</span>
          </Button>
        )}

        {activeFilter !== null && (
          <Button
            type="button"
            variant="ghost"
            size={embedded ? 'xs' : 'sm'}
            data-testid="smart-filter-clear-btn"
            onClick={() => onSelectFilter(null)}
            className="text-xs text-muted-foreground hover:text-foreground max-md:min-h-11"
          >
            {t('clearActive')}
          </Button>
        )}
      </div>
    </div>
  );
}

export interface MyWorkSmartFilterDialogProps {
  readonly open: boolean;
  readonly mode: 'create' | 'edit';
  readonly initialName: string;
  readonly initialColor: TodoFilterColor | null;
  readonly initialPinned: boolean;
  readonly initialCriteria: TodoFilterCriteria;
  readonly pending: boolean;
  readonly error: string | null;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSubmit: (value: SmartFilterFormValue) => void;
  readonly onDelete?: (() => void) | undefined;
}

export function MyWorkSmartFilterDialog({
  open,
  mode,
  initialName,
  initialColor,
  initialPinned,
  initialCriteria,
  pending,
  error,
  onOpenChange,
  onSubmit,
  onDelete,
}: MyWorkSmartFilterDialogProps) {
  const t = useTranslations('myWork.smartFilters');
  const common = useTranslations('common');

  const [name, setName] = useState(initialName);
  const [color, setColor] = useState<TodoFilterColor | null>(initialColor);
  const [pinned, setPinned] = useState(initialPinned);
  const [scope, setScope] = useState<TodoFilterScope>(initialCriteria.scope ?? 'all');
  const [dueBucket, setDueBucket] = useState<TodoFilterDueBucket>(initialCriteria.dueBucket ?? 'all');
  const [priorities, setPriorities] = useState<TodoFilterPriority[]>(initialCriteria.priorities ?? []);
  const [query, setQuery] = useState(initialCriteria.query ?? '');
  const [tagsText, setTagsText] = useState((initialCriteria.tags ?? []).join(', '));

  const togglePriority = (key: TodoFilterPriority) => {
    setPriorities((prev) => (prev.includes(key) ? prev.filter((p) => p !== key) : [...prev, key]));
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) return;
    const parsedTags = tagsText
      .split(',')
      .map((item) => item.trim().replace(/^#/, '').toLowerCase())
      .filter(Boolean);
    const trimmedQuery = query.trim();

    const criteria: TodoFilterCriteria = {
      ...(priorities.length > 0 ? { priorities } : {}),
      ...(parsedTags.length > 0 ? { tags: [...new Set(parsedTags)] } : {}),
      ...(initialCriteria.listId !== undefined ? { listId: initialCriteria.listId } : {}),
      ...(initialCriteria.projectId !== undefined ? { projectId: initialCriteria.projectId } : {}),
      ...(dueBucket !== 'all' ? { dueBucket } : {}),
      ...(trimmedQuery ? { query: trimmedQuery } : {}),
      ...(scope !== 'all' ? { scope } : {}),
    };

    onSubmit({
      name: trimmedName,
      color,
      pinned,
      criteria,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={common('close')} data-testid="smart-filter-dialog" className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{mode === 'create' ? t('dialogTitleCreate') : t('dialogTitleEdit')}</DialogTitle>
          <DialogDescription>{t('dialogDescription')}</DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="smart-filter-name">{t('nameLabel')}</Label>
            <Input
              id="smart-filter-name"
              data-testid="smart-filter-name-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={TODO_FILTER_NAME_MAX}
              placeholder={t('namePlaceholder')}
              required
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="smart-filter-scope">{t('scopeLabel')}</Label>
              <NativeSelect
                id="smart-filter-scope"
                data-testid="smart-filter-scope-select"
                value={scope}
                onChange={(e) => setScope(e.target.value as TodoFilterScope)}
              >
                {TODO_FILTER_SCOPES.map((s) => (
                  <NativeSelectOption key={s} value={s}>
                    {s === 'all' ? t('scopeAll') : s === 'personal' ? t('scopePersonal') : t('scopeTeam')}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="smart-filter-due">{t('dueBucketLabel')}</Label>
              <NativeSelect
                id="smart-filter-due"
                data-testid="smart-filter-due-select"
                value={dueBucket}
                onChange={(e) => setDueBucket(e.target.value as TodoFilterDueBucket)}
              >
                {TODO_FILTER_DUE_BUCKETS.map((bucket) => (
                  <NativeSelectOption key={bucket} value={bucket}>
                    {bucket === 'all'
                      ? t('dueAll')
                      : bucket === 'overdue'
                        ? t('dueOverdue')
                        : bucket === 'today'
                          ? t('dueToday')
                          : bucket === 'next7'
                            ? t('dueNext7')
                            : t('dueNoDate')}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <fieldset className="space-y-1.5">
            <legend className="text-xs font-medium text-foreground">{t('prioritiesLabel')}</legend>
            <div className="flex flex-wrap gap-1.5">
              {TODO_FILTER_PRIORITIES.map((key) => {
                const selected = priorities.includes(key);
                return (
                  <Button
                    key={key}
                    type="button"
                    size="sm"
                    variant={selected ? 'secondary' : 'outline'}
                    aria-pressed={selected}
                    data-testid={`smart-filter-priority-${key}`}
                    onClick={() => togglePriority(key)}
                    className="text-xs uppercase max-md:min-h-11"
                  >
                    {key.toUpperCase()}
                  </Button>
                );
              })}
            </div>
          </fieldset>

          <div className="space-y-1.5">
            <Label htmlFor="smart-filter-query">{t('queryLabel')}</Label>
            <Input
              id="smart-filter-query"
              data-testid="smart-filter-query-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              maxLength={TODO_FILTER_QUERY_MAX}
              placeholder={t('queryPlaceholder')}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="smart-filter-tags">{t('tagsLabel')}</Label>
            <Input
              id="smart-filter-tags"
              data-testid="smart-filter-tags-input"
              value={tagsText}
              onChange={(e) => setTagsText(e.target.value)}
              placeholder={t('tagsPlaceholder')}
            />
          </div>

          <fieldset className="space-y-1.5">
            <legend className="text-xs font-medium text-foreground">{t('colorLabel')}</legend>
            <div className="flex flex-wrap items-center gap-2">
              {TODO_FILTER_COLORS.map((c) => {
                const active = color === c;
                return (
                  <button
                    key={c}
                    type="button"
                    aria-label={t(`colorNames.${c}`)}
                    aria-pressed={active}
                    data-testid={`smart-filter-color-${c}`}
                    onClick={() => setColor(active ? null : c)}
                    className={cn(
                      'inline-flex size-7 items-center justify-center rounded-full border transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:size-11',
                      active ? 'border-foreground bg-accent' : 'border-border bg-background',
                    )}
                  >
                    <span className={cn('size-3.5 rounded-full', SMART_FILTER_COLOR_DOT[c])} />
                  </button>
                );
              })}
            </div>
          </fieldset>

          <label htmlFor="smart-filter-pinned" className="flex cursor-pointer items-center gap-2 text-xs text-foreground max-md:min-h-11">
            <Checkbox
              id="smart-filter-pinned"
              checked={pinned}
              onCheckedChange={(checked) => setPinned(checked === true)}
              data-testid="smart-filter-pinned-checkbox"
            />
            <span>{t('pinnedLabel')}</span>
          </label>

          {error && <ErrorText>{error}</ErrorText>}

          <DialogFooter className="flex flex-wrap items-center justify-between gap-2">
            {mode === 'edit' && onDelete ? (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={pending}
                data-testid="smart-filter-delete-btn"
                onClick={onDelete}
                className="max-md:min-h-11"
              >
                {t('deleteAction')}
              </Button>
            ) : (
              <span />
            )}
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => onOpenChange(false)}
                className="max-md:min-h-11"
              >
                {common('cancel')}
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={pending || !name.trim()}
                data-testid="smart-filter-submit-btn"
                className="max-md:min-h-11"
              >
                {mode === 'create' ? t('saveAction') : t('updateAction')}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
