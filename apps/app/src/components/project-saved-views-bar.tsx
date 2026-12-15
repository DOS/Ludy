// SPDX-License-Identifier: AGPL-3.0-only
// Project-scoped saved views strip above the board/list/timeline filter bar (#6486, ADR-0065).
// Persists viewMode, software metadata filters, task-filter bar AST, and sort per (org_id, project_id).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  PROJECT_SAVED_VIEWS_MAX,
  PROJECT_SAVED_VIEW_NAME_MAX,
  type FilterAst,
  type ProjectCustomFieldFilter,
  type ProjectSavedView,
  type ProjectSavedViewFilters,
  type ProjectSavedViewMode,
  type ProjectSavedViewSort,
  type ProjectTaskIssueType,
  type ProjectTaskPriority,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { ErrorText } from './ui.tsx';
import { clientForOrg, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { stringArraysEqual } from '../lib/projects.ts';
import { sameFilter, sameSort } from '../lib/view-filter.ts';

export interface ProjectSavedViewState {
  viewMode: ProjectSavedViewMode;
  filters: ProjectSavedViewFilters;
  sort: ProjectSavedViewSort | null;
}

const ALL_TAB = 'all';
const EMPTY_AST: FilterAst = { v: 1, all: [] };

export function resolveSavedViewPriorities(filters: ProjectSavedViewFilters): ProjectTaskPriority[] {
  return [
    ...new Set([
      ...(filters.priorities ?? []),
      ...(filters.priority !== undefined ? [filters.priority] : []),
    ]),
  ];
}

export function resolveSavedViewIssueTypes(filters: ProjectSavedViewFilters): ProjectTaskIssueType[] {
  return [
    ...new Set([
      ...(filters.issueTypes ?? []),
      ...(filters.issueType !== undefined ? [filters.issueType] : []),
    ]),
  ];
}

export function normalizeProjectCustomFieldFilters(
  customFields?: readonly ProjectCustomFieldFilter[],
): ProjectCustomFieldFilter[] | undefined {
  if (!customFields || customFields.length === 0) return undefined;
  const dedup = new Map<string, ProjectCustomFieldFilter>();
  for (const item of customFields) {
    const normalizedVal = Array.isArray(item.value) ? [...new Set(item.value)].sort() : item.value;
    dedup.set(`${item.fieldId}:${item.op}`, {
      fieldId: item.fieldId,
      op: item.op,
      ...(normalizedVal !== undefined ? { value: normalizedVal } : {}),
    });
  }
  const sorted = [...dedup.values()].sort((a, b) =>
    a.fieldId === b.fieldId ? a.op.localeCompare(b.op) : a.fieldId.localeCompare(b.fieldId),
  );
  return sorted.length > 0 ? sorted : undefined;
}

export function sameProjectCustomFieldFilters(
  a?: readonly ProjectCustomFieldFilter[],
  b?: readonly ProjectCustomFieldFilter[],
): boolean {
  const left = normalizeProjectCustomFieldFilters(a) ?? [];
  const right = normalizeProjectCustomFieldFilters(b) ?? [];
  if (left.length !== right.length) return false;
  return left.every((item, i) => {
    const other = right[i];
    if (!other || item.fieldId !== other.fieldId || item.op !== other.op) return false;
    if (Array.isArray(item.value) && Array.isArray(other.value)) {
      return stringArraysEqual(item.value, other.value);
    }
    return item.value === other.value;
  });
}

export function normalizeProjectSavedViewFilters(filters: ProjectSavedViewFilters): ProjectSavedViewFilters {
  const bar = filters.bar && filters.bar.all.length > 0 ? (filters.bar as FilterAst) : undefined;
  const labelIds = filters.labelIds && filters.labelIds.length > 0 ? [...new Set(filters.labelIds)].sort() : undefined;
  const resolvedPriorities = resolveSavedViewPriorities(filters).sort();
  const resolvedIssueTypes = resolveSavedViewIssueTypes(filters).sort();
  const firstPriority = resolvedPriorities[0];
  const firstIssueType = resolvedIssueTypes[0];
  const cycleFilter =
    filters.cycleFilter && filters.cycleFilter.mode !== 'all' ? filters.cycleFilter : undefined;
  const customFields = normalizeProjectCustomFieldFilters(filters.customFields);

  return {
    ...(resolvedPriorities.length === 1 && firstPriority !== undefined
      ? filters.priorities && filters.priorities.length > 0 && filters.priority === undefined
        ? { priorities: resolvedPriorities }
        : { priority: firstPriority }
      : resolvedPriorities.length > 1
        ? { priorities: resolvedPriorities }
        : {}),
    ...(resolvedIssueTypes.length === 1 && firstIssueType !== undefined
      ? filters.issueTypes && filters.issueTypes.length > 0 && filters.issueType === undefined
        ? { issueTypes: resolvedIssueTypes }
        : { issueType: firstIssueType }
      : resolvedIssueTypes.length > 1
        ? { issueTypes: resolvedIssueTypes }
        : {}),
    ...(labelIds !== undefined ? { labelIds } : {}),
    ...(filters.milestoneId !== undefined && filters.milestoneId !== null ? { milestoneId: filters.milestoneId } : {}),
    ...(cycleFilter !== undefined ? { cycleFilter } : {}),
    ...(filters.positionId !== undefined && filters.positionId !== '' ? { positionId: filters.positionId } : {}),
    ...(filters.includeCancelled ? { includeCancelled: true } : {}),
    ...(customFields !== undefined ? { customFields } : {}),
    ...(bar !== undefined ? { bar } : {}),
  };
}

export function sameProjectCycleFilter(
  a: ProjectSavedViewFilters['cycleFilter'],
  b: ProjectSavedViewFilters['cycleFilter'],
): boolean {
  const left = a && a.mode !== 'all' ? a : { mode: 'all' as const };
  const right = b && b.mode !== 'all' ? b : { mode: 'all' as const };
  if (left.mode !== right.mode) return false;
  if (left.mode === 'cycle' && right.mode === 'cycle') return left.cycleId === right.cycleId;
  return true;
}

export function sameProjectSavedViewFilters(a: ProjectSavedViewFilters, b: ProjectSavedViewFilters): boolean {
  const na = normalizeProjectSavedViewFilters(a);
  const nb = normalizeProjectSavedViewFilters(b);
  return (
    stringArraysEqual(resolveSavedViewPriorities(na), resolveSavedViewPriorities(nb)) &&
    stringArraysEqual(resolveSavedViewIssueTypes(na), resolveSavedViewIssueTypes(nb)) &&
    stringArraysEqual(na.labelIds ?? [], nb.labelIds ?? []) &&
    (na.milestoneId ?? null) === (nb.milestoneId ?? null) &&
    sameProjectCycleFilter(na.cycleFilter, nb.cycleFilter) &&
    (na.positionId ?? null) === (nb.positionId ?? null) &&
    Boolean(na.includeCancelled) === Boolean(nb.includeCancelled) &&
    sameProjectCustomFieldFilters(na.customFields, nb.customFields) &&
    sameFilter((na.bar ?? EMPTY_AST) as FilterAst, (nb.bar ?? EMPTY_AST) as FilterAst)
  );
}

export function hasActiveProjectSavedViewFilters(filters: ProjectSavedViewFilters, sort: ProjectSavedViewSort | null): boolean {
  const normalized = normalizeProjectSavedViewFilters(filters);
  return Object.keys(normalized).length > 0 || sort !== null;
}

export function sameProjectSavedViewState(a: ProjectSavedViewState, b: ProjectSavedViewState): boolean {
  return (
    a.viewMode === b.viewMode &&
    sameProjectSavedViewFilters(a.filters, b.filters) &&
    sameSort(a.sort, b.sort)
  );
}

export function ProjectSavedViewsBar({
  slug,
  projectId,
  viewMode,
  filters,
  sort,
  onApply,
  clearKey,
  archived = false,
  activeId: controlledActiveId,
  onActiveIdChange,
}: {
  slug: string;
  projectId: string;
  viewMode: ProjectSavedViewMode;
  filters: ProjectSavedViewFilters;
  sort: ProjectSavedViewSort | null;
  onApply: (next: ProjectSavedViewState) => void;
  clearKey?: number;
  archived?: boolean;
  activeId?: string | null | undefined;
  onActiveIdChange?: ((nextId: string | null) => void) | undefined;
}) {
  const t = useTranslations('projects.softwareMeta.savedViews');
  const nameId = useId();
  const org = useQuery(orpc.org.get.queryOptions());
  const canShare = org.data?.role === 'owner' || org.data?.role === 'admin' || org.data?.role === 'member';
  const viewsQuery = useQuery(orpc.projects.savedView.list.queryOptions({ input: { projectId } }));
  const list = viewsQuery.data?.views ?? [];

  const [uncontrolledActiveId, setUncontrolledActiveId] = useState<string | null>(null);
  const activeId = controlledActiveId !== undefined ? controlledActiveId : uncontrolledActiveId;
  const setActiveId = (nextId: string | null) => {
    setUncontrolledActiveId(nextId);
    onActiveIdChange?.(nextId);
  };
  const [mode, setMode] = useState<'none' | 'create' | 'rename'>('none');
  const [name, setName] = useState('');
  const [shared, setShared] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const selectionSeqRef = useRef(0);
  const seenProjectId = useRef(projectId);
  const seenClearKey = useRef(clearKey);

  const active = list.find((v) => v.id === activeId) ?? null;
  const gone = activeId !== null && viewsQuery.isSuccess && !viewsQuery.isFetching && active === null;

  useEffect(() => {
    if (seenProjectId.current === projectId) return;
    seenProjectId.current = projectId;
    selectionSeqRef.current += 1;
    setActiveId(null);
    setMode('none');
    setName('');
    setNotice(null);
  }, [projectId]);

  useEffect(() => {
    if (seenClearKey.current === clearKey) return;
    seenClearKey.current = clearKey;
    selectionSeqRef.current += 1;
    setActiveId(null);
    setMode('none');
    setNotice(null);
  }, [clearKey]);

  useEffect(() => {
    if (!gone) return;
    selectionSeqRef.current += 1;
    setActiveId(null);
    onApply({ viewMode: 'board', filters: {}, sort: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gone]);

  const currentState: ProjectSavedViewState = { viewMode, filters, sort };
  const dirty = active
    ? !sameProjectSavedViewState(
        { viewMode: active.viewMode, filters: active.filters, sort: active.sort },
        currentState,
      )
    : hasActiveProjectSavedViewFilters(filters, sort) ||
      viewMode === 'analytics' ||
      viewMode === 'table' ||
      viewMode === 'calendar';

  const mine = list.filter((v) => v.mine);
  const others = list.filter((v) => !v.mine);
  const full = mine.length >= PROJECT_SAVED_VIEWS_MAX;

  const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.projects.savedView.key() });

  const done = (message: string | null) => {
    setMode('none');
    setName('');
    setNotice(message);
    void refresh();
  };

  const create = useMutation({
    mutationFn: (input: { name: string; shared: boolean }) =>
      clientForOrg(slug).projects.savedView.save({
        projectId,
        name: input.name,
        viewMode,
        filters: normalizeProjectSavedViewFilters(filters),
        sort,
        shared: input.shared,
        idempotencyKey: crypto.randomUUID(),
      }),
    onMutate: () => selectionSeqRef.current,
    onSuccess: async ({ viewId }, input, seqAtStart) => {
      await refresh();
      setMode('none');
      setName('');
      setNotice(t('saved', { name: input.name }));
      if (selectionSeqRef.current === seqAtStart) {
        setActiveId(viewId);
      }
    },
  });

  const update = useMutation({
    mutationFn: (view: ProjectSavedView) =>
      clientForOrg(slug).projects.savedView.save({
        viewId: view.id,
        projectId,
        viewMode,
        filters: normalizeProjectSavedViewFilters(filters),
        sort,
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: (_, view) => done(t('updated', { name: view.name })),
  });

  const rename = useMutation({
    mutationFn: (input: { view: ProjectSavedView; name: string }) =>
      clientForOrg(slug).projects.savedView.rename({
        viewId: input.view.id,
        name: input.name,
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: (_, input) => done(t('renamed', { name: input.name })),
  });

  const share = useMutation({
    mutationFn: (view: ProjectSavedView) =>
      clientForOrg(slug).projects.savedView.setShared({
        viewId: view.id,
        shared: !view.shared,
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: (_, view) =>
      done(view.shared ? t('madePrivate', { name: view.name }) : t('madeShared', { name: view.name })),
  });

  const remove = useMutation({
    mutationFn: (view: ProjectSavedView) =>
      clientForOrg(slug).projects.savedView.delete({
        viewId: view.id,
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: (_, view) => {
      selectionSeqRef.current += 1;
      setActiveId(null);
      onApply({ viewMode: 'board', filters: {}, sort: null });
      done(t('removed', { name: view.name }));
    },
  });

  const error =
    viewsQuery.error ?? create.error ?? update.error ?? rename.error ?? share.error ?? remove.error;
  const busy =
    create.isPending || update.isPending || rename.isPending || share.isPending || remove.isPending;

  const resetErrors = () => {
    create.reset();
    update.reset();
    rename.reset();
    share.reset();
    remove.reset();
  };

  const pick = (value: string) => {
    selectionSeqRef.current += 1;
    setNotice(null);
    setMode('none');
    const view = list.find((v) => v.id === value) ?? null;
    setActiveId(view?.id ?? null);
    onApply(
      view
        ? { viewMode: view.viewMode, filters: view.filters, sort: view.sort }
        : { viewMode: 'board', filters: {}, sort: null },
    );
  };

  return (
    <div className="mb-3 space-y-2" data-testid="project-saved-views-bar">
      <div className="flex flex-wrap items-center gap-2">
        {list.length > 0 && (
          <div className="max-w-full overflow-x-auto">
            <Tabs value={active?.id ?? ALL_TAB} onValueChange={(value) => pick(String(value))}>
              <TabsList aria-label={t('label')}>
                <TabsTrigger value={ALL_TAB} data-testid="project-saved-view-all" className="min-h-11 md:min-h-8">
                  {t('all')}
                </TabsTrigger>
                {mine.map((v) => (
                  <TabsTrigger key={v.id} value={v.id} data-testid={`project-saved-view-${v.id}`} className="min-h-11 md:min-h-8">
                    {v.name}
                    {v.shared && (
                      <Badge variant="outline" className="ml-2">
                        {t('sharedBadge')}
                      </Badge>
                    )}
                  </TabsTrigger>
                ))}
                {others.map((v) => (
                  <TabsTrigger
                    key={v.id}
                    value={v.id}
                    title={t('sharedBy')}
                    data-testid={`project-saved-view-${v.id}`}
                    className="min-h-11 md:min-h-8"
                  >
                    {v.name}
                    <Badge variant="outline" className="ml-2">
                      {t('sharedBadge')}
                    </Badge>
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          </div>
        )}

        {!archived && dirty && active?.canChange && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => update.mutate(active)}
            data-testid="project-saved-view-update"
            className="min-h-11 md:min-h-8"
          >
            {t('update', { name: active.name })}
          </Button>
        )}

        {!archived && mode !== 'create' && (dirty || list.length === 0) && (
          <Button
            variant="ghost"
            size="sm"
            disabled={full}
            data-testid="project-saved-view-save"
            className="min-h-11 md:min-h-8"
            onClick={() => {
              resetErrors();
              setNotice(null);
              setShared(false);
              setName('');
              setMode('create');
            }}
          >
            {t('save')}
          </Button>
        )}

        {!archived && active?.canChange && mode !== 'rename' && (
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            data-testid="project-saved-view-rename"
            className="min-h-11 md:min-h-8"
            onClick={() => {
              resetErrors();
              setNotice(null);
              setName(active.name);
              setMode('rename');
            }}
          >
            {t('rename')}
          </Button>
        )}

        {!archived && active?.canChange && (active.mine ? canShare || active.shared : false) && (
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            data-testid="project-saved-view-share"
            className="min-h-11 md:min-h-8"
            onClick={() => share.mutate(active)}
          >
            {active.shared ? t('unshare') : t('share')}
          </Button>
        )}

        {!archived && active?.canChange && (
          <ConfirmDialog
            render={
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                data-testid="project-saved-view-delete"
                className="min-h-11 md:min-h-8"
              />
            }
            title={t('deleteTitle', { name: active.name })}
            description={active.shared ? t('deleteSharedDescription') : t('deleteDescription')}
            confirm={t('delete')}
            destructive
            onConfirm={() => remove.mutate(active)}
          >
            {t('delete')}
          </ConfirmDialog>
        )}
      </div>

      {full && dirty && <p className="text-xs text-warning">{t('limit', { limit: String(PROJECT_SAVED_VIEWS_MAX) })}</p>}

      {mode !== 'none' && (
        <form
          aria-label={mode === 'create' ? t('save') : t('rename')}
          className="flex flex-wrap items-end gap-3 rounded-lg border border-border bg-card p-3"
          data-testid="project-saved-view-form"
          onSubmit={(e) => {
            e.preventDefault();
            const value = name.trim();
            if (!value) return;
            if (mode === 'create') create.mutate({ name: value, shared: canShare && shared });
            else if (active) rename.mutate({ view: active, name: value });
          }}
        >
          <div className="min-w-48 flex-1 sm:max-w-80">
            <label htmlFor={nameId} className="text-xs text-subtle-foreground">
              {t('name')}
            </label>
            <Input
              id={nameId}
              data-testid="project-saved-view-name-input"
              className="mt-1 min-h-11 md:min-h-9"
              value={name}
              maxLength={PROJECT_SAVED_VIEW_NAME_MAX}
              required
              autoFocus
              placeholder={t('namePlaceholder')}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          {mode === 'create' && canShare && (
            <label className="flex min-h-11 items-center gap-2 text-xs text-muted-foreground md:min-h-9" title={t('shareHint')}>
              <Checkbox
                data-testid="project-saved-view-share-checkbox"
                checked={shared}
                onCheckedChange={(on) => setShared(on === true)}
              />
              {t('shareWithProject')}
            </label>
          )}
          <div className="flex gap-2">
            <Button
              type="submit"
              size="sm"
              disabled={busy || !name.trim()}
              data-testid="project-saved-view-submit"
              className="min-h-11 md:min-h-9"
            >
              {mode === 'create' ? t('create') : t('renameDo')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="project-saved-view-cancel"
              className="min-h-11 md:min-h-9"
              onClick={() => {
                setMode('none');
                resetErrors();
              }}
            >
              {t('cancel')}
            </Button>
          </div>
          {mode === 'create' && canShare && shared && (
            <p className="w-full text-xs text-subtle-foreground">{t('shareHint')}</p>
          )}
        </form>
      )}

      {error && <ErrorText>{errorMessage(error)}</ErrorText>}
      <p role="status" className="text-xs text-muted-foreground empty:hidden" data-testid="project-saved-view-notice">
        {notice}
      </p>
    </div>
  );
}
