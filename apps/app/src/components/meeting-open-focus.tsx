// SPDX-License-Identifier: AGPL-3.0-only
// "What to do first" on the Open actions tab of /meetings (#8899): one button. A click has the member's own Vy pick at most five of the open rows the member reads (the first 50 of the list, with the filters the tab
// shows), each with a one-line reason built from the row's own facts and checked by code. With AI off, the budget spent, or no pick that holds up, the same button shows the code-built top five instead (overdue first, then
// the nearest due date, then the ones nobody holds), and the panel says which of the two it is. Rows with a contact detail are not given to Vy. The answer lives only in this component's state: nothing is stored.
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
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

type CopyFeedbackState = 'idle' | 'copied' | 'failed';
type OpenFocusVars = { scopeKey: string; ask: OpenFocusAsk; epoch: number; requestId: number };
type OpenFocusOutcome =
  | { kind: 'data'; scopeKey: string; answer: OpenFocusAnswer }
  | { kind: 'error'; scopeKey: string; error: unknown };

export const COPY_FEEDBACK_RESET_MS = 4000;
const OPEN_FOCUS_MUTATION_KEY = ['meetings', 'openFocus', 'pick'] as const;
const ISO_DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Validates that a value is a real Gregorian calendar day in YYYY-MM-DD format. */
export function isValidIsoDay(value: string | null | undefined): value is string {
  if (typeof value !== 'string') return false;
  const match = ISO_DAY_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** Formats a validated Gregorian YYYY-MM-DD date string, returning an empty string on invalid input or formatter error. */
export function safeFormatIsoDay(value: string | null | undefined, formatDate: (iso: string) => string): string {
  if (!isValidIsoDay(value)) return '';
  try {
    const formatted = formatDate(value);
    return typeof formatted === 'string' && formatted !== '' && formatted !== 'Invalid Date' ? formatted : '';
  } catch {
    return '';
  }
}

/** Clamps a server-supplied count to a finite non-negative integer. */
export function safeCount(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
}

export function MeetingOpenFocus({ slug, ask }: { slug: string; ask: OpenFocusAsk }) {
  const t = useTranslations('meetings.openFocus');
  const queryClient = useQueryClient();
  const mutatingCount = useIsMutating({ mutationKey: OPEN_FOCUS_MUTATION_KEY });
  const panelId = useId();
  const runButtonRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const activeRequestIdRef = useRef(0);
  const runEpochRef = useRef(0);
  const scopeKey = canonicalOpenFocusAskKey(slug, ask);
  const latestScopeKeyRef = useRef(scopeKey);
  latestScopeKeyRef.current = scopeKey;
  const lastScopeKeyRef = useRef(scopeKey);
  const [inFlight, setInFlight] = useState(false);
  const [outcome, setOutcome] = useState<OpenFocusOutcome | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runEpochRef.current += 1;
    };
  }, []);

  const pick = useMutation({
    mutationKey: OPEN_FOCUS_MUTATION_KEY,
    mutationFn: async (vars: OpenFocusVars): Promise<OpenFocusAnswer> => orpc.meetings.openFocus.pick.call(vars.ask),
    onSuccess: (data, vars) => {
      if (!mountedRef.current || vars.epoch !== runEpochRef.current || vars.scopeKey !== latestScopeKeyRef.current) return;
      setOutcome({ kind: 'data', scopeKey: vars.scopeKey, answer: data });
    },
    onError: (error, vars) => {
      if (!mountedRef.current || vars.epoch !== runEpochRef.current || vars.scopeKey !== latestScopeKeyRef.current) return;
      setOutcome({ kind: 'error', scopeKey: vars.scopeKey, error });
    },
    onSettled: (_data, _error, vars) => {
      if (activeRequestIdRef.current === vars.requestId) {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setInFlight(false);
        }
      }
    },
  });
  const pickResetRef = useRef(pick.reset);
  pickResetRef.current = pick.reset;

  useEffect(() => {
    if (lastScopeKeyRef.current !== scopeKey) {
      lastScopeKeyRef.current = scopeKey;
      runEpochRef.current += 1;
      setOutcome(null);
      pickResetRef.current();
    }
  }, [scopeKey]);

  const locked = inFlight || mutatingCount > 0;
  const activeError = outcome !== null && outcome.kind === 'error' && outcome.scopeKey === scopeKey ? outcome.error : null;
  const activeData = outcome !== null && outcome.kind === 'data' && outcome.scopeKey === scopeKey ? outcome.answer : undefined;
  const liveAnnouncement = locked
    ? t('running')
    : activeData !== undefined
      ? activeData.picks.length === 0
        ? t('none')
        : activeData.by === 'vy'
          ? t('byVy')
          : t('byRules')
      : '';

  const handleRun = () => {
    if (inFlightRef.current || queryClient.isMutating({ mutationKey: OPEN_FOCUS_MUTATION_KEY }) > 0) return;
    inFlightRef.current = true;
    const requestId = (activeRequestIdRef.current += 1);
    const epoch = runEpochRef.current;
    setInFlight(true);
    setOutcome(null);
    pick.mutate({ scopeKey, ask, epoch, requestId });
  };

  const handleDismiss = () => {
    runEpochRef.current += 1;
    setOutcome(null);
    pickResetRef.current();
    if (runButtonRef.current?.isConnected) {
      runButtonRef.current.focus();
    }
  };

  return (
    <div className="space-y-2" data-testid="open-focus">
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
        <Button
          ref={runButtonRef}
          type="button"
          size="sm"
          variant="outline"
          className="max-md:min-h-11 max-md:min-w-11"
          loading={locked}
          disabled={locked}
          aria-controls={panelId}
          aria-expanded={Boolean(activeData)}
          onClick={handleRun}
          data-testid="open-focus-run"
        >
          {t('submit')}
        </Button>
        <span className="text-xs text-muted-foreground">{t('hint')}</span>
      </div>
      <div
        role="status"
        aria-live="polite"
        className={locked ? 'text-xs text-muted-foreground' : 'sr-only'}
        data-testid="open-focus-live"
      >
        {liveAnnouncement}
      </div>
      {activeError !== null && <ErrorText>{errorMessage(activeError)}</ErrorText>}
      <div id={panelId} className="space-y-2" data-testid="open-focus-region">
        {activeData && (
          <OpenFocusResult
            slug={slug}
            answer={activeData}
            scopeKey={scopeKey}
            onDismiss={handleDismiss}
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
  const copyBusyRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearCopyTimer = () => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      copyBusyRef.current = false;
      clearCopyTimer();
    };
  }, []);

  useEffect(() => {
    const prev = resetTokenRef.current;
    if (prev.slug !== slug || prev.scopeKey !== scopeKey || prev.answer !== answer) {
      resetTokenRef.current = { slug, scopeKey, answer };
      copySeqRef.current += 1;
      clearCopyTimer();
      setFilter('all');
      setCopyFeedback('idle');
    }
  }, [slug, scopeKey, answer]);

  const counts = countOpenFocusPicks(answer.picks);
  const visiblePicks = filterOpenFocusPicks(answer.picks, filter);
  const hasFiniteRows = typeof answer.rows === 'number' && Number.isFinite(answer.rows);
  const hasFiniteOffered = typeof answer.offered === 'number' && Number.isFinite(answer.offered);
  const safeRows = safeCount(answer.rows);
  const safeOffered = safeCount(answer.offered);
  const contactSkipped = hasFiniteRows && hasFiniteOffered ? Math.max(0, safeRows - safeOffered) : 0;
  const safeDropped = safeCount(answer.dropped);

  const handleCopyChecklist = () => {
    if (copyBusyRef.current) return;
    clearCopyTimer();
    setCopyFeedback('idle');
    const plain = formatOpenFocusChecklistPlainText(answer, {
      filter,
      heading: answer.by === 'vy' ? t('byVy') : t('byRules'),
      overdueLabel: t('overdue'),
      unassignedLabel: t('unassigned'),
      dueLabel: (date) => (date === '' ? '' : t('dueDate', { date })),
      meetingLabel: (title) => t('openMeeting', { title }),
      formatDate: (iso) => safeFormatIsoDay(iso, f.date),
    });
    if (plain === '') return;
    copyBusyRef.current = true;
    const seq = (copySeqRef.current += 1);
    const activeSlug = slug;
    const activeScopeKey = scopeKey;
    const activeAnswer = answer;
    const isSameToken = () =>
      latestTokenRef.current.slug === activeSlug &&
      latestTokenRef.current.scopeKey === activeScopeKey &&
      latestTokenRef.current.answer === activeAnswer;
    const finish = (ok: boolean) => {
      copyBusyRef.current = false;
      if (!mountedRef.current || copySeqRef.current !== seq || !isSameToken()) return;
      if (ok) {
        setCopyFeedback('copied');
        clearCopyTimer();
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null;
          if (!mountedRef.current || copySeqRef.current !== seq || !isSameToken()) return;
          setCopyFeedback('idle');
        }, COPY_FEEDBACK_RESET_MS);
      } else {
        setCopyFeedback('failed');
      }
    };
    let copyPromise: Promise<boolean>;
    try {
      copyPromise = Promise.resolve(copyWorkbenchText(plain));
    } catch {
      finish(false);
      return;
    }
    void copyPromise.then(
      (ok) => finish(ok),
      () => finish(false),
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
              className="max-md:min-h-11 max-md:min-w-11"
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
                className="max-md:min-h-11 max-md:min-w-11"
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
                  className="max-md:min-h-11 max-md:min-w-11"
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
                  className="max-md:min-h-11 max-md:min-w-11"
                  aria-pressed={active}
                  onClick={() => {
                    if (filter === kind) return;
                    setFilter(kind);
                    copySeqRef.current += 1;
                    clearCopyTimer();
                    setCopyFeedback('idle');
                  }}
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
              {visiblePicks.map((pick, index) => {
                const formattedDue = safeFormatIsoDay(pick.whenDate, f.date);
                return (
                  <li key={`${pick.id}-${index}`} className="space-y-1 rounded-md border border-border p-3 text-sm" data-testid="open-focus-pick" data-overdue={pick.overdue ? 'true' : 'false'}>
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
                      {formattedDue !== '' && (
                        <span className={pick.overdue ? 'font-medium text-destructive tabular-nums' : 'tabular-nums'} data-testid="open-focus-due">
                          {t('dueDate', { date: formattedDue })}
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
                );
              })}
            </ol>
          )}
        </>
      )}
      {answer.more && safeRows > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="open-focus-more">
          {t('more', { count: safeRows })}
        </p>
      )}
      {contactSkipped > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="open-focus-contact">
          {t('contactSkipped', { count: contactSkipped })}
        </p>
      )}
      {safeDropped > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="open-focus-dropped">
          {t('dropped', { count: safeDropped })}
        </p>
      )}
      <p className="text-xs text-muted-foreground">{t('private')}</p>
    </div>
  );
}
