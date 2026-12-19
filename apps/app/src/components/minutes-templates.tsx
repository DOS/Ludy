// SPDX-License-Identifier: AGPL-3.0-only
// The minutes templates an organization writes (#3578, part 3; workbench #9838): the settings card of an owner or admin. A template is a name and 1 to 8 sections, each a title and a hint for Vy; the keys
// are code's, made by the kernel. Archive only: an archived template is listed read only and a meeting that used it keeps its own copy. The card says in one line that a template is
// layout, not a place for names or personal details, because every member reads the active ones and Vy reads the hints.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  SECTIONS_MAX,
  SECTION_HINT_MAX,
  SECTION_TITLE_MAX,
  TEMPLATES_ACTIVE_MAX,
  TEMPLATE_NAME_MAX,
  cleanTemplateText,
  type MinutesTemplateView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Textarea } from '@ludy/ui/components/textarea';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { ErrorText, RowsSkeleton } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  TEMPLATES_SEARCH_THRESHOLD,
  capacitySummary,
  codePointLength,
  duplicateSectionTitleIndexes,
  duplicateTemplatePayload,
  filterMinutesTemplates,
  templateCounts,
  type TemplateStatusFilter,
} from '../lib/meeting-settings-workbench.ts';
import { isImeComposing } from '../lib/ime.ts';
import { toast } from '../lib/toast.ts';

const refresh = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.template.key() });
};

// Focus the first matching control once React has drawn it: a removed or moved control would otherwise drop the keyboard user back to the top of the page (WCAG 2.4.3).
// The frames it asks for are cancelled when the component unmounts first, so a closed form never has a focus call land after it.
function useFocusLater(): (...ids: string[]) => void {
  const frames = useRef(new Set<number>());
  useEffect(() => {
    const open = frames.current;
    return () => {
      for (const f of open) cancelAnimationFrame(f);
      open.clear();
    };
  }, []);
  return useCallback((...ids: string[]) => {
    const frame = requestAnimationFrame(() => {
      frames.current.delete(frame);
      for (const id of ids) {
        const el = document.getElementById(id);
        if (el) {
          el.focus();
          return;
        }
      }
    });
    frames.current.add(frame);
  }, []);
}

// True while the component is mounted: an async onSuccess must not set state or focus after it is gone.
function useMounted(): { readonly current: boolean } {
  const ref = useRef(true);
  useEffect(() => {
    ref.current = true;
    return () => {
      ref.current = false;
    };
  }, []);
  return ref;
}

let draftCounter = 0;
const nextClientId = (): string => `d${++draftCounter}`;

interface DraftSection {
  // A stable identity for the row's React key, so moving or removing a new section never hands its input to a neighbour.
  clientId: string;
  // Present for a section the template already has (it keeps its key), absent for a new one.
  key?: string;
  title: string;
  hint: string;
}

// Whether the typed template may be saved: names, titles and hints are measured in code points after cleaning, as the kernel does, so a pasted or astral-character text over a limit never reaches Save.
export function templateFormReady(name: string, sections: readonly { title: string; hint: string }[]): boolean {
  const cleanName = cleanTemplateText(name);
  return (
    cleanName !== '' &&
    codePointLength(cleanName) <= TEMPLATE_NAME_MAX &&
    sections.length > 0 &&
    sections.every((s) => {
      const title = cleanTemplateText(s.title);
      return title !== '' && codePointLength(title) <= SECTION_TITLE_MAX && codePointLength(cleanTemplateText(s.hint)) <= SECTION_HINT_MAX;
    })
  );
}

function TemplateForm({
  template,
  submitLabel,
  pending,
  error,
  onSubmit,
  onCancel,
}: {
  template: MinutesTemplateView | null;
  submitLabel: string;
  pending: boolean;
  error: unknown;
  onSubmit: (name: string, sections: DraftSection[]) => void;
  onCancel?: () => void;
}) {
  const t = useTranslations('minutesTemplates');
  const focusLater = useFocusLater();
  const idBase = template?.id ?? 'new';
  const [name, setName] = useState(template?.name ?? '');
  const [sections, setSections] = useState<DraftSection[]>(
    template ? template.sections.map((s) => ({ clientId: nextClientId(), key: s.key, title: s.title, hint: s.hint })) : [{ clientId: nextClientId(), title: '', hint: '' }],
  );
  const change = (i: number, patch: Partial<DraftSection>) => setSections((all) => all.map((s, at) => (at === i ? { ...s, ...patch } : s)));
  const move = (i: number, by: -1 | 1) => {
    const j = i + by;
    if (j < 0 || j >= sections.length) return;
    setSections((all) => {
      const next = [...all];
      [next[i], next[j]] = [next[j] as DraftSection, next[i] as DraftSection];
      return next;
    });
    // The section went to row j: the same button of that row keeps the keyboard user on it, or its twin when it is now the first or the last.
    const last = sections.length - 1;
    focusLater(`mt-${idBase}-${by === -1 ? (j === 0 ? 'down' : 'up') : j === last ? 'up' : 'down'}-${j}`);
  };
  const remove = (i: number) => {
    setSections((all) => all.filter((_, at) => at !== i));
    // The row that takes its place (or the one before, when it was the last).
    focusLater(`mt-title-${idBase}-${Math.min(i, sections.length - 2)}`);
  };
  const duplicateIndexes = duplicateSectionTitleIndexes(sections);
  const nameLength = codePointLength(cleanTemplateText(name));
  const ready = templateFormReady(name, sections) && duplicateIndexes.size === 0;
  return (
    <form
      className="mt-3 space-y-3 rounded-lg border p-3"
      onKeyDown={(e) => {
        // The Enter that confirms a Vietnamese IME word must not save the form.
        if (e.key === 'Enter' && isImeComposing(e)) e.preventDefault();
      }}
      onSubmit={(e) => {
        e.preventDefault();
        // The parent's own lock (a ref) closes the gap before React draws `pending`.
        if (!ready || pending) return;
        onSubmit(name, sections);
      }}
    >
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor={`mt-name-${idBase}`} className="text-xs font-medium">
            {t('name')}
          </label>
          <span
            className={`text-xs tabular-nums ${nameLength > TEMPLATE_NAME_MAX ? 'text-destructive' : 'text-muted-foreground'}`}
            data-testid={`mt-name-counter-${idBase}`}
          >
            {nameLength} / {TEMPLATE_NAME_MAX}
          </span>
        </div>
        <Input
          id={`mt-name-${idBase}`}
          className="max-md:min-h-11"
          value={name}
          maxLength={TEMPLATE_NAME_MAX}
          readOnly={pending}
          onChange={(e) => setName(e.target.value)}
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-medium text-muted-foreground" data-testid="minutes-template-privacy">
          {t('noPersonalData')}
        </p>
        <span className="text-xs tabular-nums text-muted-foreground" data-testid={`mt-sections-counter-${idBase}`}>
          {t('sectionsCounter', { count: String(sections.length), max: String(SECTIONS_MAX) })}
        </span>
      </div>
      <ol className="space-y-3">
        {sections.map((s, i) => {
          const titleLength = codePointLength(cleanTemplateText(s.title));
          const hintLength = codePointLength(cleanTemplateText(s.hint));
          const isDuplicateTitle = duplicateIndexes.has(i);
          return (
            <li key={s.clientId} className="space-y-1 rounded border p-2" data-testid="minutes-template-section">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <label htmlFor={`mt-title-${idBase}-${i}`} className="text-xs font-medium">
                    {t('sectionTitle', { n: String(i + 1) })}
                  </label>
                  <span className={`text-xs tabular-nums ${titleLength > SECTION_TITLE_MAX ? 'text-destructive' : 'text-muted-foreground'}`}>
                    {titleLength} / {SECTION_TITLE_MAX}
                  </span>
                </div>
                <div className="flex gap-1">
                  <Button
                    type="button"
                    id={`mt-${idBase}-up-${i}`}
                    size="sm"
                    variant="ghost"
                    className="max-md:min-h-11 max-md:min-w-11"
                    disabled={pending || i === 0}
                    aria-label={t('moveUp', { n: String(i + 1) })}
                    onClick={() => move(i, -1)}
                  >
                    &uarr;
                  </Button>
                  <Button
                    type="button"
                    id={`mt-${idBase}-down-${i}`}
                    size="sm"
                    variant="ghost"
                    className="max-md:min-h-11 max-md:min-w-11"
                    disabled={pending || i === sections.length - 1}
                    aria-label={t('moveDown', { n: String(i + 1) })}
                    onClick={() => move(i, 1)}
                  >
                    &darr;
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="max-md:min-h-11 max-md:min-w-11"
                    disabled={pending || sections.length === 1}
                    aria-label={t('removeSectionN', { n: String(i + 1) })}
                    onClick={() => remove(i)}
                  >
                    {t('removeSection')}
                  </Button>
                </div>
              </div>
              <Input
                id={`mt-title-${idBase}-${i}`}
                className="max-md:min-h-11"
                value={s.title}
                maxLength={SECTION_TITLE_MAX}
                readOnly={pending}
                aria-invalid={isDuplicateTitle || undefined}
                aria-describedby={isDuplicateTitle ? `mt-dup-${idBase}-${i}` : undefined}
                onChange={(e) => change(i, { title: e.target.value })}
              />
              {isDuplicateTitle && (
                <p id={`mt-dup-${idBase}-${i}`} className="text-xs text-destructive" role="alert" data-testid="minutes-templates-duplicate-section">
                  {t('duplicateSectionTitle')}
                </p>
              )}
              <div className="flex items-center justify-between gap-2">
                <label htmlFor={`mt-hint-${idBase}-${i}`} className="text-xs font-medium text-muted-foreground">
                  {t('sectionHint')}
                </label>
                <span className={`text-xs tabular-nums ${hintLength > SECTION_HINT_MAX ? 'text-destructive' : 'text-muted-foreground'}`}>
                  {hintLength} / {SECTION_HINT_MAX}
                </span>
              </div>
              <Textarea
                id={`mt-hint-${idBase}-${i}`}
                value={s.hint}
                maxLength={SECTION_HINT_MAX}
                readOnly={pending}
                rows={2}
                onChange={(e) => change(i, { hint: e.target.value })}
              />
            </li>
          );
        })}
      </ol>
      {error ? <ErrorText>{errorMessage(error)}</ErrorText> : null}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="max-md:min-h-11 max-md:min-w-11"
          disabled={pending || sections.length >= SECTIONS_MAX}
          onClick={() => {
            setSections((all) => [...all, { clientId: nextClientId(), title: '', hint: '' }]);
            focusLater(`mt-title-${idBase}-${sections.length}`);
          }}
        >
          {t('addSection')}
        </Button>
        <Button type="submit" size="sm" className="max-md:min-h-11 max-md:min-w-11" loading={pending} disabled={!ready}>
          {submitLabel}
        </Button>
        {onCancel && (
          <Button type="button" size="sm" variant="ghost" className="max-md:min-h-11 max-md:min-w-11" disabled={pending} onClick={onCancel}>
            {t('cancel')}
          </Button>
        )}
      </div>
    </form>
  );
}

function TemplateRow({
  template,
  canDuplicate,
  activeNames,
}: {
  template: MinutesTemplateView;
  canDuplicate: boolean;
  activeNames: readonly string[];
}) {
  const t = useTranslations('minutesTemplates');
  const focusLater = useFocusLater();
  const mounted = useMounted();
  const acting = useRef(false);
  const [editing, setEditing] = useState(false);
  const update = useMutation({
    mutationFn: (v: { name: string; sections: DraftSection[] }) =>
      orpc.meetings.template.update.call({ templateId: template.id, name: v.name, sections: v.sections }),
    onSuccess: () => {
      refresh();
      if (!mounted.current) return;
      setEditing(false);
      toast(t('saved'), 'success');
      focusLater(`mt-edit-${template.id}`);
    },
    onSettled: () => {
      acting.current = false;
    },
  });
  const archive = useMutation({
    mutationFn: () => orpc.meetings.template.archive.call({ templateId: template.id }),
    onSuccess: () => {
      refresh();
      if (!mounted.current) return;
      setEditing(false);
      toast(t('archivedDone'), 'success');
      // Its Edit and Archive buttons are gone: the focus goes to the template's name.
      focusLater(`mt-name-text-${template.id}`);
    },
    onSettled: () => {
      acting.current = false;
    },
  });
  const duplicate = useMutation({
    mutationFn: () => orpc.meetings.template.create.call(duplicateTemplatePayload(template, t('copySuffix'), activeNames)),
    onSuccess: () => {
      refresh();
      if (mounted.current) toast(t('duplicated'), 'success');
    },
    onSettled: () => {
      acting.current = false;
    },
  });
  const busy = update.isPending || archive.isPending || duplicate.isPending;
  // One action at a time on a row: the ref closes the gap before React draws the pending state.
  const run = (go: () => void) => {
    if (acting.current || busy) return;
    acting.current = true;
    update.reset();
    archive.reset();
    duplicate.reset();
    go();
  };
  return (
    <li className="py-3" data-testid="minutes-template">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          {/* React renders the name as text: markup typed into it is shown as typed. */}
          <p id={`mt-name-text-${template.id}`} tabIndex={-1} className="text-sm font-medium outline-none">
            {template.name}
          </p>
          <p className="text-xs text-muted-foreground">{t('sectionCount', { count: template.sections.length })}</p>
        </div>
        {template.archived ? (
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">{t('archived')}</Badge>
            {canDuplicate && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11 max-md:min-w-11"
                loading={duplicate.isPending}
                disabled={busy}
                aria-describedby={`mt-name-text-${template.id}`}
                data-testid="minutes-templates-duplicate"
                onClick={() => run(() => duplicate.mutate())}
              >
                {t('duplicate')}
              </Button>
            )}
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            {/* Every row has the same words: the template's name is the button's description, so a screen reader hears which one it is on. */}
            <Button
              id={`mt-edit-${template.id}`}
              size="sm"
              variant="outline"
              className="max-md:min-h-11 max-md:min-w-11"
              aria-expanded={editing}
              aria-describedby={`mt-name-text-${template.id}`}
              disabled={busy}
              onClick={() => {
                update.reset();
                if (!editing) focusLater(`mt-name-${template.id}`);
                setEditing((v) => !v);
              }}
            >
              {t('edit')}
            </Button>
            {canDuplicate && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11 max-md:min-w-11"
                loading={duplicate.isPending}
                disabled={busy}
                aria-describedby={`mt-name-text-${template.id}`}
                data-testid="minutes-templates-duplicate"
                onClick={() => run(() => duplicate.mutate())}
              >
                {t('duplicate')}
              </Button>
            )}
            <ConfirmDialog
              render={
                <Button size="sm" variant="outline" className="max-md:min-h-11 max-md:min-w-11" disabled={busy} aria-describedby={`mt-name-text-${template.id}`}>
                  {t('archive')}
                </Button>
              }
              title={t('archiveTitle')}
              description={t('archiveDescription')}
              confirm={t('archiveConfirm')}
              destructive
              onConfirm={() => run(() => archive.mutate())}
            />
          </div>
        )}
      </div>
      {!editing && (
        <ol className="mt-2 list-decimal space-y-0.5 pl-5 text-xs text-muted-foreground">
          {template.sections.map((s) => (
            <li key={s.key}>{s.title}</li>
          ))}
        </ol>
      )}
      {archive.error ? <ErrorText>{errorMessage(archive.error)}</ErrorText> : null}
      {duplicate.error ? <ErrorText>{errorMessage(duplicate.error)}</ErrorText> : null}
      {editing && !template.archived && (
        <TemplateForm
          template={template}
          submitLabel={t('save')}
          pending={update.isPending}
          error={update.error}
          onSubmit={(name, sections) => run(() => update.mutate({ name, sections }))}
          onCancel={() => {
            update.reset();
            setEditing(false);
            focusLater(`mt-edit-${template.id}`);
          }}
        />
      )}
    </li>
  );
}

function NewTemplate({ activeCount }: { activeCount: number }) {
  const t = useTranslations('minutesTemplates');
  const focusLater = useFocusLater();
  const mounted = useMounted();
  const [open, setOpen] = useState(false);
  const [round, setRound] = useState(0);
  const creating = useRef(false);
  const create = useMutation({
    mutationFn: (v: { name: string; sections: DraftSection[] }) =>
      orpc.meetings.template.create.call({ name: v.name, sections: v.sections.map(({ title, hint }) => ({ title, hint })) }),
    onSuccess: () => {
      refresh();
      if (!mounted.current) return;
      setOpen(false);
      setRound((r) => r + 1);
      toast(t('created'), 'success');
      focusLater('mt-new-open');
    },
    onSettled: () => {
      creating.current = false;
    },
  });
  if (activeCount >= TEMPLATES_ACTIVE_MAX) return <p className="mt-3 text-xs text-muted-foreground">{t('limit', { max: String(TEMPLATES_ACTIVE_MAX) })}</p>;
  if (!open)
    return (
      <Button
        id="mt-new-open"
        className="mt-3 max-md:min-h-11 max-md:min-w-11"
        size="sm"
        variant="outline"
        aria-expanded={false}
        onClick={() => {
          create.reset();
          setOpen(true);
          focusLater('mt-name-new');
        }}
      >
        {t('create')}
      </Button>
    );
  return (
    <TemplateForm
      key={round}
      template={null}
      submitLabel={t('createSubmit')}
      pending={create.isPending}
      error={create.error}
      onSubmit={(name, sections) => {
        if (creating.current) return;
        creating.current = true;
        create.mutate({ name, sections });
      }}
      onCancel={() => {
        create.reset();
        setOpen(false);
        focusLater('mt-new-open');
      }}
    />
  );
}

// Owners and admins only: the commands are theirs (meetings.template.create, update, archive); every member reads the active templates in the meeting's picker.
export function MinutesTemplatesCard() {
  const t = useTranslations('minutesTemplates');
  const focusLater = useFocusLater();
  const list = useQuery(orpc.meetings.template.list.queryOptions({ input: {} }));
  const [statusFilter, setStatusFilter] = useState<TemplateStatusFilter>('all');
  const [query, setQuery] = useState('');
  const templates = list.data?.templates ?? [];
  const counts = templateCounts(templates);
  const activeNames = templates.filter((tpl) => !tpl.archived).map((tpl) => tpl.name);
  const capacity = capacitySummary(counts.active, TEMPLATES_ACTIVE_MAX);
  const hasQuery = query.trim() !== '';
  const showStatusFilters = counts.archived > 0 || templates.length >= 2;
  const showSearch = templates.length >= TEMPLATES_SEARCH_THRESHOLD || hasQuery;
  const filtered = filterMinutesTemplates(templates, { status: statusFilter, query });
  const barTone = capacity.tone === 'full' ? 'bg-destructive' : capacity.tone === 'warning' ? 'bg-warning' : 'bg-primary';
  return (
    <Card role="region" aria-labelledby="minutes-templates-title" className="block p-4" data-testid="minutes-templates-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="minutes-templates-title" className="text-sm font-medium text-muted-foreground">
          {t('title')}
        </h2>
        {!list.isLoading && !list.error && (
          <div className="flex items-center gap-2">
            <Badge variant={capacity.tone === 'full' ? 'destructive' : 'outline'} data-testid="minutes-templates-capacity-badge">
              {t('capacityBadge', { active: String(counts.active), max: String(TEMPLATES_ACTIVE_MAX) })}
            </Badge>
            <div
              role="progressbar"
              aria-label={t('capacityLabel')}
              aria-valuenow={capacity.used}
              aria-valuemin={0}
              aria-valuemax={capacity.max}
              className="h-1.5 w-20 overflow-hidden rounded-full bg-muted"
              data-testid="minutes-templates-capacity-bar"
            >
              <div className={`h-full rounded-full transition-all ${barTone}`} style={{ width: `${capacity.percent}%` }} />
            </div>
          </div>
        )}
      </div>
      <p className="mt-2 text-sm text-muted-foreground">{t('intro')}</p>
      <p className="mt-1 text-sm font-medium">{t('noPersonalData')}</p>
      {list.isLoading ? (
        <RowsSkeleton />
      ) : list.error ? (
        <ErrorText>{errorMessage(list.error)}</ErrorText>
      ) : (
        <>
          {templates.length > 0 && (showStatusFilters || showSearch) && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              {showStatusFilters && (
                <div role="group" aria-label={t('filterLabel')} className="flex flex-wrap items-center gap-1.5" data-testid="minutes-templates-filters">
                  <Button
                    id="mt-filter-all"
                    type="button"
                    size="sm"
                    variant={statusFilter === 'all' ? 'secondary' : 'outline'}
                    aria-pressed={statusFilter === 'all'}
                    className="max-md:min-h-11 max-md:min-w-11"
                    data-testid="minutes-templates-filter-all"
                    onClick={() => setStatusFilter('all')}
                  >
                    {t('filterAll', { count: String(counts.total) })}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={statusFilter === 'active' ? 'secondary' : 'outline'}
                    aria-pressed={statusFilter === 'active'}
                    className="max-md:min-h-11 max-md:min-w-11"
                    data-testid="minutes-templates-filter-active"
                    onClick={() => setStatusFilter('active')}
                  >
                    {t('filterActive', { count: String(counts.active) })}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={statusFilter === 'archived' ? 'secondary' : 'outline'}
                    aria-pressed={statusFilter === 'archived'}
                    className="max-md:min-h-11 max-md:min-w-11"
                    data-testid="minutes-templates-filter-archived"
                    onClick={() => setStatusFilter('archived')}
                  >
                    {t('filterArchived', { count: String(counts.archived) })}
                  </Button>
                </div>
              )}
              {showSearch && (
                <div className="flex flex-wrap items-center gap-2">
                  <label htmlFor="mt-search" className="sr-only">
                    {t('searchLabel')}
                  </label>
                  <Input
                    id="mt-search"
                    type="search"
                    className="w-56 max-w-full max-md:min-h-11"
                    placeholder={t('searchPlaceholder')}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    data-testid="minutes-templates-search"
                  />
                  {hasQuery && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="max-md:min-h-11 max-md:min-w-11"
                      data-testid="minutes-templates-search-clear"
                      onClick={() => {
                        setQuery('');
                        focusLater('mt-search', 'mt-filter-all', 'mt-new-open');
                      }}
                    >
                      {t('clearSearch')}
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}
          {templates.length === 0 ? (
            <p className="mt-3 text-sm text-muted-foreground">{t('empty')}</p>
          ) : filtered.length === 0 ? (
            <div
              className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3 text-xs text-muted-foreground"
              data-testid="minutes-templates-filter-empty"
            >
              <span>{t('filterEmpty')}</span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11 max-md:min-w-11"
                data-testid="minutes-templates-filter-reset"
                onClick={() => {
                  setStatusFilter('all');
                  setQuery('');
                  focusLater('mt-search', 'mt-filter-all', 'mt-new-open');
                }}
              >
                {t('filterReset')}
              </Button>
            </div>
          ) : (
            <ul className="mt-3 divide-y">
              {filtered.map((tpl) => (
                <TemplateRow key={tpl.id} template={tpl} canDuplicate={counts.active < TEMPLATES_ACTIVE_MAX} activeNames={activeNames} />
              ))}
            </ul>
          )}
          <NewTemplate activeCount={counts.active} />
        </>
      )}
    </Card>
  );
}
