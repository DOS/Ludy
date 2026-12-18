// SPDX-License-Identifier: AGPL-3.0-only
// "What to do first" on the Open actions tab of /meetings (#8899): one button. A click has the member's own Vy pick at most five of the open rows the member reads (the first 50 of the list, with the filters the tab
// shows), each with a one-line reason built from the row's own facts and checked by code. With AI off, the budget spent, or no pick that holds up, the same button shows the code-built top five instead (overdue first, then
// the nearest due date, then the ones nobody holds), and the panel says which of the two it is. Rows with a contact detail are not given to Vy. The answer lives only in this component's state: nothing is stored.
import { useMutation } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { OpenFocusAnswer, OpenFocusAsk } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import {
  OPEN_FOCUS_FILTERS,
  canonicalOpenFocusAskKey,
  copyWorkbenchText,
  countOpenFocusPicks,
  filterOpenFocusPicks,
  formatOpenFocusChecklistPlainText,
  type OpenFocusFilter,
} from '../lib/meeting-notes-focus-workbench.ts';

const COPY_FEEDBACK_MS = 4000;
type CopyFeedbackState = 'idle' | 'copied' | 'failed';
type OpenFocusVars = { scopeKey: string; ask: OpenFocusAsk };

export function MeetingOpenFocus({ slug, ask }: { slug: string; ask: OpenFocusAsk }) {
  const t = useTranslations('meetings.openFocus');
  const panelId = useId();
  const runButtonRef = useRef<HTMLButtonElement | null>(null);
  const scopeKey = canonicalOpenFocusAskKey(slug, ask);
  const lastScopeKeyRef = useRef(scopeKey);
  const pick = useMutation({
    mutationFn: (vars: OpenFocusVars): Promise<OpenFocusAnswer> => orpc.meetings.openFocus.pick.call(vars.ask),
  });
  const pickResetRef = useRef(pick.reset);
  pickResetRef.current = pick.reset;

  useEffect(() => {
    if (lastScopeKeyRef.current !== scopeKey) {
      lastScopeKeyRef.current = scopeKey;
      pickResetRef.current();
    }
  }, [scopeKey]);

  const matchesScope = pick.variables?.scopeKey === scopeKey;
  const activePending = pick.isPending && matchesScope;
  const activeError = matchesScope ? pick.error : null;
  const activeData = matchesScope ? pick.data : undefined;

  return (
    <div className="space-y-2" data-testid="open-focus">
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
        <Button
          ref={runButtonRef}
          type="button"
          size="sm"
          variant="outline"
          className="max-md:min-h-11"
          loading={activePending}
          disabled={activePending}
          aria-controls={panelId}
          onClick={() => pick.mutate({ scopeKey, ask })}
          data-testid="open-focus-run"
        >
          {t('submit')}
        </Button>
        <span className="text-xs text-muted-foreground">{t('hint')}</span>
      </div>
      <div id={panelId} aria-live="polite" className="space-y-2" data-testid="open-focus-live">
        {activePending && <p className="text-xs text-muted-foreground">{t('running')}</p>}
        {activeError && <ErrorText>{errorMessage(activeError)}</ErrorText>}
        {activeData && (
          <OpenFocusResult
            slug={slug}
            answer={activeData}
            scopeKey={scopeKey}
            onDismiss={() => {
              pick.reset();
              runButtonRef.current?.focus();
            }}
          />
        )}
      </div>
    </div>
  );
}

// The answer from the server's answer alone: the picks, each with its row's own facts and Vy's reason when Vy made the pick, and what the answer says about itself (who ordered them, why code did, what was left out).
export function OpenFocusResult({
  slug,
  answer,
  scopeKey,
  onDismiss,
}: {
  slug: string;
  answer: OpenFocusAnswer;
  scopeKey?: string | undefined;
  onDismiss?: (() => void) | undefined;
}) {
  const t = useTranslations('meetings.openFocus');
  const f = useFormat();
  const [filter, setFilter] = useState<OpenFocusFilter>('all');
  const [copyFeedback, setCopyFeedback] = useState<CopyFeedbackState>('idle');
  const mountedRef = useRef(true);
  const latestTokenRef = useRef<{ slug: string; scopeKey: string | undefined; answer: OpenFocusAnswer }>({
    slug,
    scopeKey,
    answer,
  });
  latestTokenRef.current = { slug, scopeKey, answer };
  const resetTokenRef = useRef<{ slug: string; scopeKey: string | undefined; answer: OpenFocusAnswer }>({
    slug,
    scopeKey,
    answer,
  });
  const copySeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const prev = resetTokenRef.current;
    if (prev.slug !== slug || prev.scopeKey !== scopeKey || prev.answer !== answer) {
      resetTokenRef.current = { slug, scopeKey, answer };
      copySeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      setFilter('all');
      setCopyFeedback('idle');
    }
  }, [slug, scopeKey, answer]);

  const counts = countOpenFocusPicks(answer.picks);
  const visiblePicks = filterOpenFocusPicks(answer.picks, filter);

  const handleCopyChecklist = () => {
    const plain = formatOpenFocusChecklistPlainText(answer, {
      filter,
      heading: answer.by === 'vy' ? t('byVy') : t('byRules'),
      overdueLabel: t('overdue'),
      unassignedLabel: t('unassigned'),
      dueLabel: (date) => t('dueDate', { date }),
      meetingLabel: (title) => t('openMeeting', { title }),
      formatDate: (iso) => f.date(iso),
    });
    if (plain === '') return;
    const seq = (copySeqRef.current += 1);
    const activeSlug = slug;
    const activeScopeKey = scopeKey;
    const activeAnswer = answer;
    const isSameToken = () =>
      latestTokenRef.current.slug === activeSlug &&
      latestTokenRef.current.scopeKey === activeScopeKey &&
      latestTokenRef.current.answer === activeAnswer;
    void copyWorkbenchText(plain).then(
      (ok) => {
        if (!mountedRef.current || copySeqRef.current !== seq || !isSameToken()) return;
        setCopyFeedback(ok ? 'copied' : 'failed');
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          if (mountedRef.current && copySeqRef.current === seq && isSameToken()) {
            setCopyFeedback('idle');
          }
        }, COPY_FEEDBACK_MS);
      },
      () => {
        if (!mountedRef.current || copySeqRef.current !== seq || !isSameToken()) return;
        setCopyFeedback('failed');
      },
    );
  };

  return (
    <div className="space-y-2 rounded-lg border border-border bg-card p-3" data-testid="open-focus-panel" data-by={answer.by}>
      {answer.picks.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm text-muted-foreground" data-testid="open-focus-none">
            {t('none')}
          </p>
          {onDismiss !== undefined && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="max-md:min-h-11"
              onClick={onDismiss}
              data-testid="open-focus-dismiss"
            >
              {t('workbench.dismiss')}
            </Button>
          )}
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-semibold" data-testid="open-focus-by">
              {answer.by === 'vy' ? t('byVy') : t('byRules')}
            </p>
            <div className="flex flex-wrap items-center gap-1.5" data-testid="open-focus-actions">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11"
                disabled={visiblePicks.length === 0}
                onClick={handleCopyChecklist}
                data-testid="open-focus-copy"
              >
                {t('workbench.copyChecklist')}
              </Button>
              {onDismiss !== undefined && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="max-md:min-h-11"
                  onClick={onDismiss}
                  data-testid="open-focus-dismiss"
                >
                  {t('workbench.dismiss')}
                </Button>
              )}
            </div>
          </div>
          {answer.by === 'rules' && (
            <p className="text-xs text-muted-foreground" data-testid="open-focus-rules">
              {t('rulesHint')}
              {answer.why !== null && ` ${t(`why.${answer.why}`)}`}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('workbench.filterLabel')} data-testid="open-focus-filters">
            {OPEN_FOCUS_FILTERS.map((kind) => {
              const active = filter === kind;
              const label =
                kind === 'all'
                  ? t('workbench.filterAll', { count: counts.all })
                  : kind === 'overdue'
                    ? t('workbench.filterOverdue', { count: counts.overdue })
                    : t('workbench.filterUnassigned', { count: counts.unassigned });
              return (
                <Button
                  key={kind}
                  type="button"
                  size="sm"
                  variant={active ? 'secondary' : 'outline'}
                  className="max-md:min-h-11"
                  aria-pressed={active}
                  onClick={() => setFilter(kind)}
                  data-testid={`open-focus-filter-${kind}`}
                >
                  {label}
                </Button>
              );
            })}
          </div>
          <p
            role="status"
            aria-live="polite"
            className={copyFeedback === 'failed' ? 'text-xs text-destructive' : copyFeedback === 'copied' ? 'text-xs text-muted-foreground' : 'sr-only'}
            data-testid="open-focus-copy-status"
          >
            {copyFeedback === 'copied' ? t('workbench.copied') : copyFeedback === 'failed' ? t('workbench.copyFailed') : ''}
          </p>
          {visiblePicks.length === 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="open-focus-empty-filter">
              {t('workbench.filterEmpty')}
            </p>
          ) : (
            <ol className="space-y-2">
              {visiblePicks.map((pick, index) => (
                <li key={pick.id} className="space-y-1 rounded-md border border-border p-3 text-sm" data-testid="open-focus-pick" data-overdue={pick.overdue ? 'true' : 'false'}>
                  <div className="flex min-w-0 max-w-full flex-wrap items-start justify-between gap-2">
                    <p className="min-w-0 flex-1 whitespace-pre-wrap break-words font-medium text-foreground">
                      <span className="tabular-nums text-muted-foreground">{`${index + 1}. `}</span>
                      {pick.title}
                    </p>
                    {pick.overdue && (
                      <Badge variant="destructive" className="shrink-0" data-testid="open-focus-overdue">
                        {t('overdue')}
                      </Badge>
                    )}
                  </div>
                  <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    {pick.whenDate !== null && (
                      <span className={pick.overdue ? 'font-medium text-destructive tabular-nums' : 'tabular-nums'} data-testid="open-focus-due">
                        {t('dueDate', { date: f.date(pick.whenDate) })}
                      </span>
                    )}
                    {!pick.assigned && (
                      <Badge variant="secondary" data-testid="open-focus-unassigned">
                        {t('unassigned')}
                      </Badge>
                    )}
                    <Link
                      to="/$slug/meetings/$id"
                      params={{ slug, id: pick.meetingId }}
                      className="inline-flex max-md:min-h-11 items-center break-words font-medium text-foreground underline-offset-2 hover:underline focus-visible:underline"
                      data-testid="open-focus-meeting-link"
                    >
                      {t('openMeeting', { title: pick.meetingTitle })}
                    </Link>
                  </div>
                  {pick.reason !== null && (
                    <p className="text-xs text-foreground" data-testid="open-focus-reason">
                      {pick.reason}
                    </p>
                  )}
                </li>
              ))}
            </ol>
          )}
        </>
      )}
      {answer.more && (
        <p className="text-xs text-muted-foreground" data-testid="open-focus-more">
          {t('more', { count: answer.rows })}
        </p>
      )}
      {answer.offered < answer.rows && (
        <p className="text-xs text-muted-foreground" data-testid="open-focus-contact">
          {t('contactSkipped', { count: answer.rows - answer.offered })}
        </p>
      )}
      {answer.dropped > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="open-focus-dropped">
          {t('dropped', { count: answer.dropped })}
        </p>
      )}
      <p className="text-xs text-muted-foreground">{t('private')}</p>
    </div>
  );
}
