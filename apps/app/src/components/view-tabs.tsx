// SPDX-License-Identifier: AGPL-3.0-only
// Tabs of saved views above a list's filter bar (CRM plan 6, steps K3 and K4, #2227, #2228, #10660): "Tất cả", optional
// 1-click built-in presets, then the member's own views, then the org's shared ones. Picking a tab hands its filter and
// sort to the screen (`onApply`); once the screen's filter or sort moves away from the picked view, the tabs offer to
// save the change into that view (its owner, or an owner or admin for a shared one) or as a new one in a clean Dialog.
// Active view actions (rename, share, delete) sit in a compact `...` menu. All CRM-specific props remain optional so
// tasks.tsx, projects.tsx, and existing callers stay 100% backward-compatible.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  FILTER_MAX_CONDITIONS,
  SAVED_VIEW_LIMIT,
  SAVED_VIEW_NAME_MAX,
  type FilterAst,
  type FilterCondition,
  type SavedViewSort,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@ludy/ui/components/dropdown-menu';
import { Input } from '@ludy/ui/components/input';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { sameFilter, sameSort } from '../lib/view-filter.ts';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { ErrorText } from './ui.tsx';

export type SavedView = Awaited<ReturnType<typeof client.savedViews.list>>[number];

export interface ViewState {
  filters: FilterAst;
  sort: SavedViewSort | null;
}

export interface ViewPreset {
  id: string;
  label: string;
  filters: FilterAst;
  sort?: SavedViewSort | null | undefined;
}

const ALL = 'all';
export const NO_FILTER: FilterAst = { v: 1, all: [] };

// Strips a single screen-owned implicit field (such as `kind` on Contacts/Companies) so dirty comparisons match.
export function stripConditionField(ast: FilterAst, field: string): FilterAst {
  if (!ast.all.some((c) => c.field === field)) return ast;
  return { ...ast, all: ast.all.filter((c) => c.field !== field) };
}

// Tags a saved filter with the screen's implicit condition while respecting FILTER_MAX_CONDITIONS.
export function applyImplicitCondition(ast: FilterAst, implicitCondition?: FilterCondition): FilterAst {
  if (!implicitCondition) return ast;
  const stripped = stripConditionField(ast, implicitCondition.field);
  if (stripped.all.length >= FILTER_MAX_CONDITIONS) return stripped;
  return { ...stripped, all: [...stripped.all, implicitCondition] };
}

export async function completeSavedViewCreate(opts: {
  viewId: string;
  seqAtStart: number;
  currentSeq: () => number;
  refresh: () => Promise<unknown>;
  selectCreated: (viewId: string) => void;
  closeForm: () => void;
}): Promise<boolean> {
  // Wait for the refreshed list before selecting the new tab so `gone` never sees a stale cache without `viewId` and wipes filters.
  await opts.refresh();
  opts.closeForm();
  if (opts.currentSeq() !== opts.seqAtStart) return false;
  opts.selectCreated(opts.viewId);
  return true;
}

export function ViewTabs({
  scope,
  filters,
  sort,
  onApply,
  clearKey,
  presets,
  implicitCondition,
  filterViews,
  activeViewId,
  onActiveViewChange,
  appliedViewRef,
}: {
  scope: string;
  filters: FilterAst;
  sort: SavedViewSort | null;
  onApply: (next: ViewState) => void;
  // Changed by the screen when it replaces the filter itself, not through the bar (the deals board's "Xem tất cả", #3489):
  // the tabs then drop the picked view, so they never offer to save that unrelated filter into it.
  clearKey?: number | undefined;
  // Optional 1-click built-in filter presets rendered after "Tất cả" even when 0 custom saved views exist (#10660).
  presets?: readonly ViewPreset[] | undefined;
  // Optional screen-owned condition (e.g. `kind='person'` on Contacts) injected on save and stripped on dirty comparison.
  implicitCondition?: FilterCondition | undefined;
  // Optional filter hiding saved views that belong to another sibling screen on the same scope (e.g. Contacts vs Companies).
  filterViews?: ((view: SavedView) => boolean) | undefined;
  // Optional controlled active view ID for URL `?view=` and localStorage persistence across navigations.
  activeViewId?: string | null | undefined;
  onActiveViewChange?: ((viewId: string | null) => void) | undefined;
  // Optional caller-owned ref tracking the last applied view ID so remounting ViewTabs after an in-page tab switch
  // (e.g. Deals Board <-> Reports) never overwrites dirty filters back to the saved view.
  appliedViewRef?: { current: string | null } | undefined;
}) {
  const t = useTranslations('savedViews');
  const common = useTranslations('common');
  const nameId = useId();
  const org = useQuery(orpc.org.get.queryOptions());
  // Viewers read only, but keep private views of their own: they may not share one with the org.
  const canShare = org.data?.role === 'owner' || org.data?.role === 'admin' || org.data?.role === 'member';
  const views = useQuery(orpc.savedViews.list.queryOptions({ input: { scope } }));
  const allViews = views.data ?? [];
  const list = filterViews ? allViews.filter(filterViews) : allViews;
  const controlled = activeViewId !== undefined;
  const [internalActiveId, setInternalActiveId] = useState<string | null>(null);
  const currentActiveId = controlled ? activeViewId : internalActiveId;
  const setActiveView = (next: string | null) => {
    if (!controlled) setInternalActiveId(next);
    onActiveViewChange?.(next);
  };
  const selectionSeqRef = useRef(0);
  const internalAppliedRef = useRef<string | null>(null);
  const appliedRestoredIdRef = appliedViewRef ?? internalAppliedRef;
  const activePreset = presets?.find((p) => p.id === currentActiveId) ?? null;
  const active = activePreset ? null : (list.find((v) => v.id === currentActiveId) ?? null);
  const [mode, setMode] = useState<'none' | 'create' | 'rename'>('none');
  const [dialogKind, setDialogKind] = useState<'create' | 'rename'>('create');
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [name, setName] = useState('');
  const [shared, setShared] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // When a persisted activeViewId resolves (either a preset or a newly loaded saved view), apply its filters once.
  useEffect(() => {
    if (currentActiveId === null) {
      appliedRestoredIdRef.current = null;
      return;
    }
    if (appliedRestoredIdRef.current === currentActiveId) return;
    if (activePreset) {
      appliedRestoredIdRef.current = currentActiveId;
      onApply({ filters: activePreset.filters, sort: activePreset.sort ?? null });
    } else if (active) {
      appliedRestoredIdRef.current = currentActiveId;
      onApply({ filters: active.filters as FilterAst, sort: active.sort });
    }
    // onApply is the screen's setter pair; runs once per resolved view ID.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentActiveId, activePreset, active]);

  // The picked view is gone (deleted here or by its owner, or filtered out): the screen leaves its filter too, not only the tab.
  const gone = currentActiveId !== null && activePreset === null && views.isSuccess && !views.isFetching && active === null;
  useEffect(() => {
    if (!gone) return;
    selectionSeqRef.current += 1;
    appliedRestoredIdRef.current = null;
    setActiveView(null);
    setMode((m) => (m === 'rename' ? 'none' : m));
    setDeleteOpen(false);
    onApply({ filters: NO_FILTER, sort: null });
    // onApply is the screen's setter pair; the effect runs once per disappearance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gone]);

  // The screen replaced the filter on its own (`clearKey` moved): no view stays picked, and a pending create does not pick its view either.
  const seenClearKey = useRef(clearKey);
  useEffect(() => {
    if (seenClearKey.current === clearKey) return;
    seenClearKey.current = clearKey;
    selectionSeqRef.current += 1;
    appliedRestoredIdRef.current = null;
    setActiveView(null);
    setMode('none');
    setDeleteOpen(false);
    setNotice(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clearKey]);

  const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.savedViews.key() });

  // Strip the screen's implicit condition on both sides so screens like Contacts/Companies never show false dirty state.
  const compareFilters = implicitCondition ? stripConditionField(filters, implicitCondition.field) : filters;
  const activeCompareFilters = active
    ? implicitCondition
      ? stripConditionField(active.filters as FilterAst, implicitCondition.field)
      : (active.filters as FilterAst)
    : null;
  const presetCompareFilters = activePreset
    ? implicitCondition
      ? stripConditionField(activePreset.filters, implicitCondition.field)
      : activePreset.filters
    : null;

  const dirty = activeCompareFilters
    ? !(sameFilter(activeCompareFilters, compareFilters) && sameSort(active!.sort, sort))
    : presetCompareFilters
      ? !(sameFilter(presetCompareFilters, compareFilters) && sameSort(activePreset!.sort ?? null, sort))
      : compareFilters.all.length > 0 || sort !== null;

  const mine = list.filter((v) => v.mine);
  const others = list.filter((v) => !v.mine);
  // Count against the full scope list because the backend limit applies per (member, scope).
  const full = allViews.filter((v) => v.mine).length >= SAVED_VIEW_LIMIT;

  const done = (message: string | null) => {
    setMode('none');
    setName('');
    setNotice(message);
    void refresh();
  };
  const create = useMutation({
    mutationFn: (input: { name: string; shared: boolean }) =>
      client.savedViews.save({
        scope,
        name: input.name,
        filters: applyImplicitCondition(filters, implicitCondition),
        sort,
        shared: input.shared,
      }),
    onMutate: () => selectionSeqRef.current,
    onSuccess: ({ viewId }, input, seqAtStart) =>
      completeSavedViewCreate({
        viewId,
        seqAtStart,
        currentSeq: () => selectionSeqRef.current,
        refresh,
        selectCreated: (id) => {
          appliedRestoredIdRef.current = id;
          setActiveView(id);
        },
        closeForm: () => {
          setMode('none');
          setName('');
          setNotice(t('saved', { name: input.name }));
        },
      }),
  });
  const update = useMutation({
    mutationFn: (view: SavedView) =>
      client.savedViews.save({
        viewId: view.id,
        filters: applyImplicitCondition(filters, implicitCondition),
        sort,
      }),
    onSuccess: (_, view) => done(t('updated', { name: view.name })),
  });
  const rename = useMutation({
    mutationFn: (input: { view: SavedView; name: string }) => client.savedViews.rename({ viewId: input.view.id, name: input.name }),
    onSuccess: (_, input) => done(t('renamed', { name: input.name })),
  });
  const share = useMutation({
    mutationFn: (view: SavedView) => client.savedViews.setShared({ viewId: view.id, shared: !view.shared }),
    onSuccess: (_, view) => done(view.shared ? t('madePrivate', { name: view.name }) : t('madeShared', { name: view.name })),
  });
  const remove = useMutation({
    mutationFn: (view: SavedView) => client.savedViews.remove({ viewId: view.id }),
    onSuccess: (_, view) => {
      selectionSeqRef.current += 1;
      appliedRestoredIdRef.current = null;
      setDeleteOpen(false);
      setActiveView(null);
      onApply({ filters: NO_FILTER, sort: null });
      done(t('removed', { name: view.name }));
    },
  });
  const error = views.error ?? create.error ?? update.error ?? rename.error ?? share.error ?? remove.error;
  const busy = create.isPending || update.isPending || rename.isPending || share.isPending || remove.isPending;

  const pick = (value: string) => {
    selectionSeqRef.current += 1;
    setNotice(null);
    setMode('none');
    setDeleteOpen(false);
    if (value === ALL) {
      appliedRestoredIdRef.current = null;
      setActiveView(null);
      onApply({ filters: NO_FILTER, sort: null });
      return;
    }
    const preset = presets?.find((p) => p.id === value) ?? null;
    if (preset) {
      appliedRestoredIdRef.current = preset.id;
      setActiveView(preset.id);
      onApply({ filters: preset.filters, sort: preset.sort ?? null });
      return;
    }
    const view = list.find((v) => v.id === value) ?? null;
    appliedRestoredIdRef.current = view?.id ?? null;
    setActiveView(view?.id ?? null);
    onApply(view ? { filters: view.filters as FilterAst, sort: view.sort } : { filters: NO_FILTER, sort: null });
  };

  const tab = (v: SavedView) => (
    <TabsTrigger key={v.id} value={v.id}>
      {v.name}
      {v.shared && (
        <Badge variant="outline" className="ml-2">
          {t('sharedBadge')}
        </Badge>
      )}
    </TabsTrigger>
  );

  const resetErrors = () => {
    create.reset();
    update.reset();
    rename.reset();
    share.reset();
    remove.reset();
  };

  const hasPresets = Boolean(presets && presets.length > 0);
  // With no presets, no saved view, nothing to save and nothing said, the strip would hold one tab, "Tất cả", that does nothing (#3647).
  if (!hasPresets && list.length === 0 && currentActiveId === null && !dirty && mode === 'none' && notice === null && !error) return null;

  const selectedValue = activePreset?.id ?? active?.id ?? ALL;
  const dialogError = create.error ?? rename.error;
  const inlineError = mode === 'none' ? error : views.error ?? update.error ?? share.error ?? remove.error;

  return (
    <div className="mb-3 space-y-2" data-testid="view-tabs">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 max-w-full overflow-x-auto">
          <Tabs value={selectedValue} onValueChange={(value) => pick(String(value))}>
            <TabsList aria-label={t('label')}>
              <TabsTrigger value={ALL}>{t('all')}</TabsTrigger>
              {presets?.map((p) => (
                <TabsTrigger key={p.id} value={p.id} data-testid={`view-preset-${p.id}`}>
                  {p.label}
                </TabsTrigger>
              ))}
              {mine.map(tab)}
              {others.map((v) => (
                <TabsTrigger key={v.id} value={v.id} title={t('sharedBy')}>
                  {v.name}
                  <Badge variant="outline" className="ml-2">
                    {t('sharedBadge')}
                  </Badge>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>
        {(dirty || active?.canChange) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {dirty && active?.canChange && (
              <Button variant="outline" size="sm" className={PHONE_TARGET} disabled={busy} onClick={() => update.mutate(active)}>
                {t('update', { name: active.name })}
              </Button>
            )}
            {dirty && (
              <Button
                variant="ghost"
                size="sm"
                className={PHONE_TARGET}
                disabled={full}
                onClick={() => {
                  resetErrors();
                  setNotice(null);
                  setShared(false);
                  setName('');
                  setDialogKind('create');
                  setMode('create');
                }}
              >
                {t('save')}
              </Button>
            )}
            {active?.canChange && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  data-testid="view-tabs-actions"
                  disabled={busy}
                  aria-label={t('actionsMenu', { name: active.name })}
                  render={<Button type="button" variant="ghost" size="sm" className={PHONE_TARGET} disabled={busy} />}
                >
                  <span aria-hidden="true">⋯</span>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    data-testid="view-tabs-action-rename"
                    disabled={busy}
                    onClick={() => {
                      resetErrors();
                      setNotice(null);
                      setName(active.name);
                      setDialogKind('rename');
                      setMode('rename');
                    }}
                  >
                    <ProjectIcon name="edit" className="size-3.5" />
                    {t('rename')}
                  </DropdownMenuItem>
                  {(active.mine ? canShare || active.shared : false) && (
                    <DropdownMenuItem
                      data-testid="view-tabs-action-share"
                      disabled={busy}
                      onClick={() => share.mutate(active)}
                    >
                      <ProjectIcon name="users" className="size-3.5" />
                      {active.shared ? t('unshare') : t('share')}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    data-testid="view-tabs-action-delete"
                    disabled={busy}
                    className="text-destructive data-highlighted:text-destructive"
                    onClick={() => setDeleteOpen(true)}
                  >
                    <ProjectIcon name="trash" className="size-3.5" />
                    {t('delete')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        )}
      </div>
      {full && dirty && <p className="text-xs text-warning">{t('limit', { limit: String(SAVED_VIEW_LIMIT) })}</p>}
      <Dialog
        open={mode !== 'none'}
        onOpenChange={(open) => {
          if (!open) {
            setMode('none');
            resetErrors();
          }
        }}
      >
        <DialogContent closeLabel={common('close')} data-testid="view-tabs-dialog">
          <DialogHeader>
            <DialogTitle>{dialogKind === 'create' ? t('save') : t('rename')}</DialogTitle>
          </DialogHeader>
          <form
            aria-label={dialogKind === 'create' ? t('save') : t('rename')}
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              const value = name.trim();
              if (!value) return;
              if (mode === 'create') create.mutate({ name: value, shared: canShare && shared });
              else if (active) rename.mutate({ view: active, name: value });
            }}
          >
            <div>
              <label htmlFor={nameId} className="text-xs text-subtle-foreground">
                {t('name')}
              </label>
              <Input
                id={nameId}
                className="mt-1"
                value={name}
                maxLength={SAVED_VIEW_NAME_MAX}
                required
                autoFocus
                placeholder={t('namePlaceholder')}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            {mode === 'create' && canShare && (
              <div className="space-y-1">
                <label className="flex items-center gap-2 text-xs text-muted-foreground" title={t('shareHint')}>
                  <Checkbox checked={shared} onCheckedChange={(on) => setShared(on === true)} />
                  {t('shareWithOrg')}
                </label>
                {shared && <p className="text-xs text-subtle-foreground">{t('shareHint')}</p>}
              </div>
            )}
            {dialogError && <ErrorText>{errorMessage(dialogError)}</ErrorText>}
            <DialogFooter>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={PHONE_TARGET}
                onClick={() => {
                  setMode('none');
                  resetErrors();
                }}
              >
                {t('cancel')}
              </Button>
              <Button type="submit" size="sm" className={PHONE_TARGET} disabled={busy || !name.trim()}>
                {dialogKind === 'create' ? t('create') : t('renameDo')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      {active?.canChange && (
        <ConfirmDialog
          open={deleteOpen}
          onOpenChange={setDeleteOpen}
          title={t('deleteTitle', { name: active.name })}
          description={active.shared ? t('deleteSharedDescription') : t('deleteDescription')}
          confirm={t('delete')}
          destructive
          onConfirm={() => {
            setDeleteOpen(false);
            remove.mutate(active);
          }}
        />
      )}
      {inlineError && <ErrorText>{errorMessage(inlineError)}</ErrorText>}
      <p role="status" className="text-xs text-muted-foreground empty:hidden">
        {notice}
      </p>
    </div>
  );
}
