// SPDX-License-Identifier: AGPL-3.0-only
// The shared minutes page (#4822, docs/plan/meetings.md): /-/minutes#<token>, opened from a link the recorder sent to a person outside the org, with no account. It shows the PUBLISHED minutes of one meeting and
// nothing else: the title, the dates, the summary, the decisions and the action items, with the name of the org that shared it. Every text is shown as text (the summary keeps its line breaks), never as markup.
// The token stays after the # and goes to the API in a POST body only, with no cookie and no Referer; a link that does not open gets one neutral message. The page asks search engines to keep it out
// of their index while it is open, and prints on A4 like the quote page. There is no AI part here: the page is the recorder's published text.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { useTranslations } from 'use-intl';
import { vietnamToday, type MinutesPage } from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Button } from '@ludy/ui/components/button';
import { Logo, ScreenTitle, Spinner } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { ApiError } from '../lib/errors.ts';
import { addNoindexMeta, loadMinutesPage } from '../lib/minutes-link.ts';
import { minutesTokenOfHash, subscribeToHash } from '../lib/minutes-hash.ts';
import { usePrintInLight } from '../lib/print.ts';

// What the page is showing: the minutes, a wait, the one refusal for a link that does not open, a too-busy answer or any other failure.
export type MinutesView =
  | { kind: 'loading' }
  | { kind: 'ok'; page: MinutesPage }
  | { kind: 'invalid' }
  | { kind: 'rateLimited' }
  | { kind: 'error' };

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})(?:[TtZz\s]|$)/;
const MAX_JS_DATE_MS = 8.64e15;
const VIETNAM_OFFSET_MS = 7 * 3_600_000;
const ZERO_WIDTH_AND_FORMAT_RE = /[\p{Cf}\u034F\u180E]/gu;
const NON_NEWLINE_CONTROL_AND_FORMAT_RE = /(?!\n)[\p{Cc}\p{Cf}\u034F\u180E]/gu;
const LINE_BREAK_RE = /\r\n?|\u0085|\u2028|\u2029/g;

function scrubLoneSurrogates(value: string): string {
  const stripped = value.replace(/\p{Cs}/gu, '');
  return typeof stripped.toWellFormed === 'function' ? stripped.toWellFormed() : stripped;
}

/** Strips lone surrogates, bidi/zero-width format characters, and C0/C1 controls for single-line display. */
export function sanitizeMinutesInlineText(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  return scrubLoneSurrogates(value)
    .replace(ZERO_WIDTH_AND_FORMAT_RE, '')
    .replace(/[\u0085\u2028\u2029\r\n\t\v\f]+/g, ' ')
    .replace(/\p{Cc}/gu, '')
    .replace(/ {2,}/g, ' ')
    .trim();
}

/** Strips lone surrogates, bidi/zero-width format characters, and C0/C1 controls while preserving line breaks. */
export function sanitizeMinutesMultilineText(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  return scrubLoneSurrogates(value)
    .replace(LINE_BREAK_RE, '\n')
    .replace(/\t/g, ' ')
    .replace(NON_NEWLINE_CONTROL_AND_FORMAT_RE, '');
}

/** Validates that a YYYY-MM-DD string is a real Gregorian calendar date (including leap-year rules). */
export function isValidIsoCalendarDay(value: string): boolean {
  const match = ISO_DAY_RE.exec(value);
  if (!match || !match[1] || !match[2] || !match[3]) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  probe.setUTCHours(0, 0, 0, 0);
  return (
    Number.isFinite(probe.getTime()) &&
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/** Formats an ISO timestamp as a Vietnam calendar day without throwing RangeError on malformed or out-of-bounds dates. */
export function formatSafeMinutesDay(iso: unknown, formatDateFn: (value: string) => string): string {
  const clean = sanitizeMinutesInlineText(iso);
  if (clean === '') return '';
  const prefixMatch = ISO_DATETIME_DATE_PREFIX_RE.exec(clean);
  if (!prefixMatch || !prefixMatch[1] || !isValidIsoCalendarDay(prefixMatch[1])) return '';
  const parsed = new Date(clean);
  const ms = parsed.getTime();
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_JS_DATE_MS) return '';
  const shiftedMs = ms + VIETNAM_OFFSET_MS;
  if (!Number.isFinite(shiftedMs) || Math.abs(shiftedMs) > MAX_JS_DATE_MS) return '';
  try {
    const vnDay = vietnamToday(parsed);
    if (!isValidIsoCalendarDay(vnDay)) return '';
    return sanitizeMinutesInlineText(formatDateFn(vnDay));
  } catch {
    return '';
  }
}

/** Formats an action item due value: real YYYY-MM-DD dates use the locale formatter; free text or invalid calendar dates stay scrubbed plain text. */
export function formatSafeMinutesDue(due: unknown, formatDateFn: (value: string) => string): string {
  const clean = sanitizeMinutesInlineText(due);
  if (clean === '') return '';
  if (!isValidIsoCalendarDay(clean)) return clean;
  try {
    return sanitizeMinutesInlineText(formatDateFn(clean)) || clean;
  } catch {
    return clean;
  }
}

/** Calls window.print() safely when available, returning false without throwing in restricted or non-browser environments. */
export function safePrintWindow(
  win: { print?: unknown } | null | undefined = typeof window !== 'undefined' ? window : undefined,
): boolean {
  if (!win || typeof win !== 'object') return false;
  let printFn: unknown;
  try {
    printFn = win.print;
  } catch {
    return false;
  }
  if (typeof printFn !== 'function') return false;
  try {
    printFn.call(win);
    return true;
  } catch {
    return false;
  }
}

export function MinutesPageView({ view, onRetry }: { view: MinutesView; onRetry?: (() => void) | undefined }) {
  const t = useTranslations('minutesPage');
  const f = useFormat();
  const page = view.kind === 'ok' ? view.page : null;
  const title = page ? sanitizeMinutesInlineText(page.title) || t('untitled') : '';
  const orgName = page ? sanitizeMinutesInlineText(page.orgName) : '';
  const meetingDate = page && page.startedAt ? formatSafeMinutesDay(page.startedAt, f.date) : '';
  const publishedDate = page ? formatSafeMinutesDay(page.publishedAt, f.date) : '';
  const dateLine = [
    meetingDate ? t('meetingDate', { date: meetingDate }) : '',
    publishedDate ? t('publishedOn', { date: publishedDate }) : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const summary = page ? sanitizeMinutesMultilineText(page.summary) : '';
  const decisions =
    page && Array.isArray(page.decisions)
      ? page.decisions.map((d) => sanitizeMinutesMultilineText(d)).filter((d) => d.trim() !== '')
      : [];
  const actionItems =
    page && Array.isArray(page.actionItems)
      ? page.actionItems
          .map((a) => ({
            text: sanitizeMinutesMultilineText(a?.text),
            due: formatSafeMinutesDue(a?.due, f.date),
          }))
          .filter((a) => a.text.trim() !== '')
      : [];
  const leftOut =
    page && typeof page.leftOut === 'number' && Number.isFinite(page.leftOut) && page.leftOut > 0
      ? Math.floor(page.leftOut)
      : 0;

  return (
    <main
      className="mx-auto max-w-3xl space-y-6 px-4 py-6 print:max-w-none print:p-0"
      aria-busy={view.kind === 'loading' || undefined}
      data-testid="minutes-page"
    >
      <ScreenTitle name={page ? title : t('heading')} />
      {!page && (
        <h1 className="break-words text-xl font-semibold text-foreground">{t('heading')}</h1>
      )}
      {view.kind === 'loading' && (
        <div role="status" aria-live="polite" data-testid="minutes-loading">
          <Spinner />
        </div>
      )}
      {view.kind === 'invalid' && (
        // A link that does not open says the same thing whatever the reason (expired, revoked, never made, switched off): the reader cannot fix it, the sender can.
        <div className="space-y-1 rounded-md border border-border p-6 text-sm text-muted-foreground" role="alert" data-testid="minutes-invalid">
          <p>{t('invalid')}</p>
          <p className="text-foreground">{t('invalidNext')}</p>
        </div>
      )}
      {view.kind === 'rateLimited' && (
        <div className="space-y-3" role="alert" data-testid="minutes-rate-limited">
          <Alert variant="destructive" role="none" className="border-destructive/30 bg-destructive/10">
            {t('rateLimited')}
          </Alert>
          {onRetry && (
            <Button type="button" variant="outline" className="min-h-11" onClick={onRetry}>
              {t('retry')}
            </Button>
          )}
        </div>
      )}
      {view.kind === 'error' && (
        <div className="space-y-3" role="alert" data-testid="minutes-error">
          <Alert variant="destructive" role="none" className="border-destructive/30 bg-destructive/10">
            {t('error')}
          </Alert>
          {onRetry && (
            <Button type="button" variant="outline" className="min-h-11" onClick={onRetry}>
              {t('retry')}
            </Button>
          )}
        </div>
      )}
      {page && (
        <article className="space-y-6 text-sm" aria-labelledby="minutes-title">
          <header className="space-y-2">
            {orgName !== '' && (
              <p className="text-xs font-medium text-muted-foreground" data-testid="minutes-shared-by">
                {t('sharedBy', { org: orgName })}
              </p>
            )}
            <h1 id="minutes-title" className="break-words text-xl font-semibold text-foreground">
              {title}
            </h1>
            {dateLine !== '' && (
              <p className="text-muted-foreground" data-testid="minutes-dates">
                {dateLine}
              </p>
            )}
            <p className="rounded-md border border-border bg-muted/40 p-3 text-muted-foreground print:hidden" data-testid="minutes-read-only">
              {t('readOnly')}
            </p>
            <div className="flex justify-start print:hidden">
              <Button type="button" variant="outline" className="min-h-11" onClick={() => void safePrintWindow()}>
                {t('print')}
              </Button>
            </div>
          </header>

          {summary.trim() !== '' && (
            <section className="space-y-1 print:break-inside-avoid" aria-labelledby="minutes-summary-title">
              <h2 id="minutes-summary-title" className="text-xs font-medium text-muted-foreground">
                {t('summary')}
              </h2>
              {/* Text with its line breaks kept; a tag in it stays a tag on the screen. */}
              <p className="break-words whitespace-pre-line text-foreground" data-testid="minutes-summary">
                {summary}
              </p>
            </section>
          )}

          <section className="space-y-1 print:break-inside-avoid" aria-labelledby="minutes-decisions-title">
            <h2 id="minutes-decisions-title" className="text-xs font-medium text-muted-foreground">
              {t('decisions')}
            </h2>
            {decisions.length === 0 ? (
              <p className="text-muted-foreground">{t('noDecisions')}</p>
            ) : (
              <ol className="list-decimal space-y-1 pl-5 text-foreground" data-testid="minutes-decisions">
                {decisions.map((d, i) => (
                  <li key={i} className="break-words whitespace-pre-line">
                    {d}
                  </li>
                ))}
              </ol>
            )}
          </section>

          <section className="space-y-1" aria-labelledby="minutes-actions-title">
            <h2 id="minutes-actions-title" className="text-xs font-medium text-muted-foreground">
              {t('actions')}
            </h2>
            {actionItems.length === 0 ? (
              // Every item left out for holding a contact detail: only the note below says so, not "no action items were assigned", which would be untrue.
              leftOut === 0 && <p className="text-muted-foreground">{t('noActions')}</p>
            ) : (
              <ul role="list" className="divide-y divide-border border-y border-border" data-testid="minutes-actions">
                {actionItems.map((a, i) => (
                  <li key={i} className="space-y-0.5 py-3 print:break-inside-avoid" data-testid="minutes-action">
                    <p className="break-words whitespace-pre-line font-medium text-foreground">{a.text}</p>
                    {a.due !== '' && <p className="break-words text-muted-foreground">{t('due', { due: a.due })}</p>}
                  </li>
                ))}
              </ul>
            )}
            {leftOut > 0 && (
              <p className="text-xs text-muted-foreground" data-testid="minutes-left-out">
                {t('leftOut', { count: leftOut })}
              </p>
            )}
          </section>
        </article>
      )}
      <footer className="flex justify-center pt-2 text-xs text-subtle-foreground print:hidden">
        <Logo />
      </footer>
    </main>
  );
}

export function MinutesPublicPage() {
  const queryClient = useQueryClient();
  // The token follows the address: a hash-only change in this tab shows the other minutes (the query is keyed by the token).
  const token = useSyncExternalStore(subscribeToHash, minutesTokenOfHash, minutesTokenOfHash);
  // Every request counts as an open of the link on the recorder's list, so the page asks once per token and never again on its own (no refetch on focus or on reconnect).
  const query = useQuery({
    queryKey: ['minutes-page', token],
    queryFn: ({ signal }) => loadMinutesPage(token as string, fetch, signal),
    enabled: token !== null,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const retryLockRef = useRef<symbol | null>(null);
  const { isFetching, refetch } = query;

  // Purge prior cached minutes entries on token switch so shared browsers do not retain earlier links' published content.
  useEffect(() => {
    retryLockRef.current = null;
    queryClient.removeQueries({
      queryKey: ['minutes-page'],
      predicate: (cached) => token === null || cached.queryKey.length !== 2 || cached.queryKey[1] !== token,
    });
  }, [queryClient, token]);

  // Purge all cached minutes entries when leaving the route so published minutes are not left in shared browser memory.
  useEffect(
    () => () => {
      retryLockRef.current = null;
      queryClient.removeQueries({ queryKey: ['minutes-page'] });
    },
    [queryClient],
  );

  usePrintInLight();
  // Search engines keep the page out of their index while it is open; the tag is taken out when the page goes.
  useEffect(() => addNoindexMeta(document), []);

  const handleRetry = useCallback(() => {
    if (token === null || isFetching || retryLockRef.current !== null) return;
    const lock = Symbol('minutes-retry');
    retryLockRef.current = lock;
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(refetch({ cancelRefetch: false }));
    } catch {
      if (retryLockRef.current === lock) retryLockRef.current = null;
      return;
    }
    const release = () => {
      if (retryLockRef.current === lock) retryLockRef.current = null;
    };
    void pending.then(release, release);
  }, [isFetching, refetch, token]);

  const view = minutesViewOf(token, query);
  return <MinutesPageView view={view} onRetry={isFetching ? undefined : handleRetry} />;
}

// The state of the query as one of the views; a missing or malformed token is the same refusal as a link the server does not know.
export function minutesViewOf(token: string | null, query: { isLoading: boolean; isFetching?: boolean; error: unknown; data: MinutesPage | null | undefined }): MinutesView {
  if (token === null) return { kind: 'invalid' };
  // Minutes already on screen stay on screen: a failed request after them (a network blip, a 429) does not replace them.
  if (query.data) return { kind: 'ok', page: query.data };
  // A retry in flight shows the wait, not the earlier error.
  if (query.isLoading || query.isFetching) return { kind: 'loading' };
  if (query.error) return query.error instanceof ApiError && query.error.status === 429 ? { kind: 'rateLimited' } : { kind: 'error' };
  return query.data === null ? { kind: 'invalid' } : { kind: 'loading' };
}
