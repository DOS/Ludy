// SPDX-License-Identifier: AGPL-3.0-only
// The glossary an organization keeps (#4043, step 2; workbench #9838): the settings card of an owner or admin. A term is a product name, an acronym or a piece of jargon; the kernel cleans it and keeps at
// most 60. Nobody else reads this list, so the card says in one line that it is no place for people's or customers' names, phone numbers or addresses. A term is shown as the text it is.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { GLOSSARY_TERMS_MAX, GLOSSARY_TERM_DIGITS_MAX, GLOSSARY_TERM_MAX, type GlossaryTermView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { Input } from '@ludy/ui/components/input';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { ErrorText, RowsSkeleton } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  GLOSSARY_SEARCH_THRESHOLD,
  assessGlossaryDraft,
  capacitySummary,
  filterGlossaryTerms,
} from '../lib/meeting-settings-workbench.ts';
import { toast } from '../lib/toast.ts';

const refresh = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.glossary.key() });
};

// Focus the first matching control once React has drawn it: a removed control would otherwise drop the keyboard user back to the top of the page (WCAG 2.4.3).
function focusLater(...ids: string[]): void {
  requestAnimationFrame(() => {
    for (const id of ids) {
      const el = document.getElementById(id);
      if (el) {
        el.focus();
        return;
      }
    }
  });
}

function problemMessage(
  t: ReturnType<typeof useTranslations<'glossary'>>,
  problem: ReturnType<typeof assessGlossaryDraft>['problem'],
): string | null {
  if (problem === null) return null;
  if (problem === 'too_long') return t('problem.too_long', { max: String(GLOSSARY_TERM_MAX) });
  if (problem === 'too_many_digits') return t('problem.too_many_digits', { max: String(GLOSSARY_TERM_DIGITS_MAX) });
  return t(`problem.${problem}`);
}

function TermRow({ term, terms }: { term: GlossaryTermView; terms: readonly GlossaryTermView[] }) {
  const t = useTranslations('glossary');
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(term.term);
  const assessment = assessGlossaryDraft(text, terms, term.id);
  const showValidation = text.trim() !== '';
  const problem = showValidation ? problemMessage(t, assessment.problem) : null;
  const duplicateWarn = !problem && showValidation && assessment.duplicate;
  const alertId = problem ? `gl-edit-problem-${term.id}` : duplicateWarn ? `gl-edit-duplicate-${term.id}` : undefined;
  const update = useMutation({
    mutationFn: () => orpc.meetings.glossary.update.call({ termId: term.id, term: text }),
    onSuccess: () => {
      setEditing(false);
      refresh();
      toast(t('saved'), 'success');
      focusLater(`gl-edit-${term.id}`);
    },
  });
  const remove = useMutation({
    mutationFn: () => orpc.meetings.glossary.remove.call({ termId: term.id }),
    onSuccess: () => {
      refresh();
      toast(t('removed'), 'success');
      // The row is gone: the focus goes to the field that adds a term.
      focusLater('gl-new');
    },
  });
  return (
    <li className="py-2" data-testid="glossary-term">
      {editing ? (
        <form
          className="space-y-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            if (assessment.canSubmit) update.mutate();
          }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={`gl-text-${term.id}`} className="sr-only">
              {t('termLabel')}
            </label>
            <Input
              id={`gl-text-${term.id}`}
              className="max-w-xs max-md:min-h-11"
              value={text}
              maxLength={GLOSSARY_TERM_MAX * 2}
              aria-invalid={alertId !== undefined || undefined}
              aria-describedby={alertId}
              onChange={(e) => setText(e.target.value)}
            />
            <span
              className={`text-xs tabular-nums ${assessment.length > GLOSSARY_TERM_MAX ? 'text-destructive' : 'text-muted-foreground'}`}
              data-testid={`glossary-edit-counter-${term.id}`}
            >
              {assessment.length} / {GLOSSARY_TERM_MAX}
            </span>
            <Button type="submit" size="sm" className="max-md:min-h-11 max-md:min-w-11" loading={update.isPending} disabled={!assessment.canSubmit}>
              {t('save')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="max-md:min-h-11 max-md:min-w-11"
              onClick={() => {
                setEditing(false);
                setText(term.term);
                focusLater(`gl-edit-${term.id}`);
              }}
            >
              {t('cancel')}
            </Button>
          </div>
          {problem && (
            <p id={`gl-edit-problem-${term.id}`} className="text-xs text-destructive" role="alert" data-testid={`glossary-edit-problem-${term.id}`}>
              {problem}
            </p>
          )}
          {duplicateWarn && (
            <p id={`gl-edit-duplicate-${term.id}`} className="text-xs text-destructive" role="alert" data-testid={`glossary-edit-duplicate-${term.id}`}>
              {t('duplicateWarning')}
            </p>
          )}
        </form>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {/* React renders the term as text: markup typed into it is shown as typed. */}
          <p id={`gl-term-${term.id}`} className="text-sm font-medium">{term.term}</p>
          <div className="flex gap-2">
            <Button
              id={`gl-edit-${term.id}`}
              size="sm"
              variant="outline"
              className="max-md:min-h-11 max-md:min-w-11"
              aria-describedby={`gl-term-${term.id}`}
              onClick={() => {
                setText(term.term);
                setEditing(true);
                focusLater(`gl-text-${term.id}`);
              }}
            >
              {t('edit')}
            </Button>
            <ConfirmDialog
              render={
                <Button size="sm" variant="outline" className="max-md:min-h-11 max-md:min-w-11" aria-describedby={`gl-term-${term.id}`}>
                  {t('remove')}
                </Button>
              }
              title={t('removeTitle')}
              description={t('removeDescription')}
              confirm={t('removeConfirm')}
              destructive
              onConfirm={() => remove.mutate()}
            />
          </div>
        </div>
      )}
      {update.error ? <ErrorText>{errorMessage(update.error)}</ErrorText> : null}
      {remove.error ? <ErrorText>{errorMessage(remove.error)}</ErrorText> : null}
    </li>
  );
}

function NewTerm({ terms }: { terms: readonly GlossaryTermView[] }) {
  const t = useTranslations('glossary');
  const [text, setText] = useState('');
  const assessment = assessGlossaryDraft(text, terms);
  const showValidation = text.trim() !== '';
  const problem = showValidation ? problemMessage(t, assessment.problem) : null;
  const duplicateWarn = !problem && showValidation && assessment.duplicate;
  const alertId = problem ? 'gl-new-problem' : duplicateWarn ? 'gl-new-duplicate' : undefined;
  const add = useMutation({
    mutationFn: () => orpc.meetings.glossary.add.call({ term: text }),
    onSuccess: () => {
      setText('');
      refresh();
      toast(t('added'), 'success');
      focusLater('gl-new');
    },
  });
  if (terms.length >= GLOSSARY_TERMS_MAX) return <p className="mt-3 text-xs text-muted-foreground">{t('limit', { max: String(GLOSSARY_TERMS_MAX) })}</p>;
  return (
    <form
      className="mt-3 space-y-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        if (assessment.canSubmit) add.mutate();
      }}
    >
      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="gl-new" className="text-xs font-medium text-muted-foreground">
              {t('termLabel')}
            </label>
            <span
              className={`text-xs tabular-nums ${assessment.length > GLOSSARY_TERM_MAX ? 'text-destructive' : 'text-muted-foreground'}`}
              data-testid="glossary-new-counter"
            >
              {assessment.length} / {GLOSSARY_TERM_MAX}
            </span>
          </div>
          <Input
            id="gl-new"
            className="w-64 max-w-full max-md:min-h-11"
            value={text}
            maxLength={GLOSSARY_TERM_MAX * 2}
            aria-invalid={alertId !== undefined || undefined}
            aria-describedby={alertId}
            onChange={(e) => setText(e.target.value)}
          />
        </div>
        <Button type="submit" size="sm" variant="outline" className="max-md:min-h-11 max-md:min-w-11" loading={add.isPending} disabled={!assessment.canSubmit}>
          {t('add')}
        </Button>
      </div>
      {problem && (
        <p id="gl-new-problem" className="text-xs text-destructive" role="alert" data-testid="glossary-new-problem">
          {problem}
        </p>
      )}
      {duplicateWarn && (
        <p id="gl-new-duplicate" className="text-xs text-destructive" role="alert" data-testid="glossary-new-duplicate">
          {t('duplicateWarning')}
        </p>
      )}
      {add.error ? <ErrorText>{errorMessage(add.error)}</ErrorText> : null}
    </form>
  );
}

// Owners and admins only: the commands and the list are theirs (meetings.glossary.add, update, remove, list); a member has no glossary screen. The list sits behind a native disclosure, closed
// at first, so the apps tab of Settings stays under the 1200 px every tab keeps (e2e/tests/settings-tabs.spec.ts).
export function GlossaryCard() {
  const t = useTranslations('glossary');
  const list = useQuery(orpc.meetings.glossary.list.queryOptions({ input: {} }));
  const [query, setQuery] = useState('');
  const terms = list.data?.terms ?? [];
  const capacity = capacitySummary(terms.length, GLOSSARY_TERMS_MAX);
  const hasQuery = query.trim() !== '';
  const showSearch = terms.length >= GLOSSARY_SEARCH_THRESHOLD || hasQuery;
  const filtered = filterGlossaryTerms(terms, query);
  const barTone = capacity.tone === 'full' ? 'bg-destructive' : capacity.tone === 'warning' ? 'bg-warning' : 'bg-primary';
  return (
    <Card role="region" aria-labelledby="glossary-title" className="block p-0" data-testid="glossary-card">
      <DisclosureCard
        title={
          <span id="glossary-title" className="text-sm font-medium text-muted-foreground">
            {t('title')}
          </span>
        }
        summary={terms.length > 0 ? t('openWithCount', { count: String(terms.length), max: String(GLOSSARY_TERMS_MAX) }) : t('open')}
        badge={
          terms.length > 0 ? (
            <Badge variant={capacity.tone === 'full' ? 'destructive' : 'secondary'} data-testid="glossary-capacity-badge">
              {t('capacityBadge', { count: String(terms.length), max: String(GLOSSARY_TERMS_MAX) })}
            </Badge>
          ) : undefined
        }
        keepMounted
        className="border-0"
      >
        <p className="text-muted-foreground">{t('intro')}</p>
        <p className="mt-1 font-medium">{t('noPersonalData')}</p>
        {list.isLoading ? (
          <RowsSkeleton />
        ) : list.error ? (
          <ErrorText>{errorMessage(list.error)}</ErrorText>
        ) : (
          <>
            {terms.length === 0 ? (
              <p className="mt-3 text-muted-foreground">{t('empty')}</p>
            ) : (
              <>
                <div className="mt-3 space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs text-muted-foreground">{t('count', { count: String(terms.length), max: String(GLOSSARY_TERMS_MAX) })}</p>
                    {hasQuery && (
                      <span className="text-xs text-muted-foreground" role="status" data-testid="glossary-filtered-count">
                        {t('filteredCount', { shown: String(filtered.length), total: String(terms.length) })}
                      </span>
                    )}
                  </div>
                  <div
                    role="progressbar"
                    aria-label={t('capacityLabel')}
                    aria-valuenow={capacity.used}
                    aria-valuemin={0}
                    aria-valuemax={capacity.max}
                    className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                    data-testid="glossary-capacity-bar"
                  >
                    <div className={`h-full rounded-full transition-all ${barTone}`} style={{ width: `${capacity.percent}%` }} />
                  </div>
                </div>
                {showSearch && (
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <label htmlFor="gl-search" className="sr-only">
                      {t('searchLabel')}
                    </label>
                    <Input
                      id="gl-search"
                      type="search"
                      className="max-w-xs max-md:min-h-11"
                      placeholder={t('searchPlaceholder')}
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      data-testid="glossary-search"
                    />
                    {hasQuery && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="max-md:min-h-11 max-md:min-w-11"
                        data-testid="glossary-search-clear"
                        onClick={() => {
                          setQuery('');
                          focusLater('gl-search', 'gl-new');
                        }}
                      >
                        {t('clearSearch')}
                      </Button>
                    )}
                  </div>
                )}
                {filtered.length === 0 ? (
                  <div
                    className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3 text-xs text-muted-foreground"
                    data-testid="glossary-filter-empty"
                  >
                    <span>{t('filterEmpty')}</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="max-md:min-h-11 max-md:min-w-11"
                      data-testid="glossary-filter-reset"
                      onClick={() => {
                        setQuery('');
                        focusLater('gl-search', 'gl-new');
                      }}
                    >
                      {t('filterReset')}
                    </Button>
                  </div>
                ) : (
                  <ul className="mt-1 divide-y">
                    {filtered.map((x) => (
                      <TermRow key={x.id} term={x} terms={terms} />
                    ))}
                  </ul>
                )}
              </>
            )}
            <NewTerm terms={terms} />
          </>
        )}
      </DisclosureCard>
    </Card>
  );
}
