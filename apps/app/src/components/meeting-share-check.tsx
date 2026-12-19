// SPDX-License-Identifier: AGPL-3.0-only
// "Kiểm tra trước khi chia sẻ ra ngoài" (#9049): on the share-link tab and the follow-up mail tab, the recorder can have their own coworker point at the lines of the PUBLISHED minutes an outsider should probably
// not read. The coworker writes no text: the screen shows the published line next to a fixed label of this app (never a judgment of a person), and says plainly that "nothing found" is not "safe".
//   - shown only to the recorder of a meeting with published minutes, with AI on and the budget not spent; with AI off the share tabs work exactly as before;
//   - a failed or unreadable answer says "could not check", never "nothing found";
//   - nothing is stored or sent, and the check never blocks the share.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { ShareCheckAnswer, ShareCheckStatus } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import {
  copyDeliveryText,
  countShareCheckFlagsByCategory,
  filterShareCheckFlags,
  formatShareCheckChecklistCopy,
  presentShareCheckCategories,
  type ShareCheckCategoryFilter,
} from '../lib/meeting-delivery-workbench.ts';

// A sensitive read that leaves an audit row: no refetch on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

const SHARE_CHECK_RUN_CODES = [
  'SHARE_CHECK_UNPARSABLE',
  'SHARE_CHECK_TIMEOUT',
  'SHARE_CHECK_FAILED',
  'SHARE_CHECK_BUSY',
  'SHARE_CHECK_EMPTY',
  'AI_BUDGET_EXHAUSTED',
  'AI_STOPPED',
  'VY_RUN_BUSY',
] as const;

const TERMINAL_FAILED_ANSWER_CODES = new Set<string>([
  'AI_BUDGET_EXHAUSTED',
  'AI_STOPPED',
  'SHARE_CHECK_EMPTY',
]);

const TERMINAL_HTTP_STATUSES = new Set<number>([403, 404, 409, 422]);

const TERMINAL_THROWN_ERROR_CODES = new Set<string>([
  'FORBIDDEN',
  'VY_NOT_ALLOWED',
  'NOT_FOUND',
  'CONFLICT',
  'UNPROCESSABLE_CONTENT',
  'SHARE_CHECK_NOT_PUBLISHED',
  'SHARE_CHECK_EMPTY',
  'SHARE_CHECK_OFF',
  'AI_BUDGET_EXHAUSTED',
  'AI_STOPPED',
]);

const currentOrgOf = (): string => {
  try {
    return typeof getCurrentOrg === 'function' ? (getCurrentOrg() ?? '') : '';
  } catch {
    return '';
  }
};

const scopeOf = (meetingId: string, org: string): string => `${org}\0${meetingId}`;

function isTerminalShareCheckThrownError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { status?: unknown; statusCode?: unknown; code?: unknown; data?: { code?: unknown } | null };
  if (typeof e.status === 'number' && TERMINAL_HTTP_STATUSES.has(e.status)) return true;
  if (typeof e.statusCode === 'number' && TERMINAL_HTTP_STATUSES.has(e.statusCode)) return true;
  const code =
    typeof e.code === 'string' && e.code
      ? e.code
      : typeof e.data?.code === 'string' && e.data?.code
        ? e.data.code
        : null;
  return code !== null && TERMINAL_THROWN_ERROR_CODES.has(code);
}

export const shareCheckRunCodeOf = (code: string | null): (typeof SHARE_CHECK_RUN_CODES)[number] | 'default' =>
  SHARE_CHECK_RUN_CODES.find((c) => c === code) ?? 'default';

export interface ShareCheckBodyProps {
  status: ShareCheckStatus;
  answer: ShareCheckAnswer | undefined;
  running: boolean;
  error: string | null;
  onRun: () => void;
}

/** What the section shows: what Vy will read, the button, and the result. A plain component of its props, so it renders on the server for the tests. */
export function ShareCheckBody({ status, answer, running, error, onRun }: ShareCheckBodyProps) {
  const t = useTranslations('meetings.shareCheck');
  const f = useFormat();
  const scopeRef = useRef(status.meetingId);
  const mountedRef = useRef(true);
  const copySeqRef = useRef(0);
  const copyingRef = useRef(false);
  const [scopedFilter, setScopedFilter] = useState<{
    meetingId: string;
    answer: ShareCheckAnswer | undefined;
    value: ShareCheckCategoryFilter;
  }>({ meetingId: status.meetingId, answer, value: 'all' });
  const [scopedCopy, setScopedCopy] = useState<{
    meetingId: string;
    answer: ShareCheckAnswer | undefined;
    filter: ShareCheckCategoryFilter;
    state: 'idle' | 'copying' | 'copied' | 'failed';
  }>({ meetingId: status.meetingId, answer, filter: 'all', state: 'idle' });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      copyingRef.current = false;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = status.meetingId;
    copySeqRef.current += 1;
    copyingRef.current = false;
    setScopedFilter((prev) =>
      prev.meetingId === status.meetingId && prev.answer === answer && prev.value === 'all'
        ? prev
        : { meetingId: status.meetingId, answer, value: 'all' },
    );
    setScopedCopy((prev) =>
      prev.meetingId === status.meetingId && prev.answer === answer && prev.filter === 'all' && prev.state === 'idle'
        ? prev
        : { meetingId: status.meetingId, answer, filter: 'all', state: 'idle' },
    );
  }, [status.meetingId, answer]);

  const flags = answer?.state === 'checked' ? answer.flags : [];
  const counts = countShareCheckFlagsByCategory(flags);
  const categories = presentShareCheckCategories(flags);
  const activeFilter: ShareCheckCategoryFilter =
    scopedFilter.meetingId === status.meetingId && scopedFilter.answer === answer ? scopedFilter.value : 'all';
  const activeCopyState =
    scopedCopy.meetingId === status.meetingId && scopedCopy.answer === answer && scopedCopy.filter === activeFilter
      ? scopedCopy.state
      : 'idle';
  const copying = activeCopyState === 'copying';
  const visibleFlags = filterShareCheckFlags(flags, activeFilter);

  const handleFilterChange = (nextFilter: ShareCheckCategoryFilter) => {
    if (nextFilter === activeFilter) return;
    copySeqRef.current += 1;
    copyingRef.current = false;
    setScopedFilter({ meetingId: status.meetingId, answer, value: nextFilter });
    setScopedCopy({ meetingId: status.meetingId, answer, filter: nextFilter, state: 'idle' });
  };

  const handleCopyFlags = () => {
    if (copyingRef.current || visibleFlags.length === 0) return;
    const text = formatShareCheckChecklistCopy({
      flags: visibleFlags,
      labels: {
        header: t('workbench.copyHeader'),
        lineLabel: (n) => t('line', { n: String(n) }),
        kindLabel: (kind) => t(`kinds.${kind}`),
        categoryLabel: (category) => t(`categories.${category}`),
        note: answer ? t('checkedNote', { checked: String(answer.checked) }) : undefined,
      },
    });
    const seq = ++copySeqRef.current;
    const reqMeetingId = status.meetingId;
    const reqAnswer = answer;
    const reqFilter = activeFilter;
    copyingRef.current = true;
    setScopedCopy({ meetingId: reqMeetingId, answer: reqAnswer, filter: reqFilter, state: 'copying' });
    const settle = (ok: boolean) => {
      if (copySeqRef.current === seq) {
        copyingRef.current = false;
      }
      if (!mountedRef.current || copySeqRef.current !== seq || scopeRef.current !== reqMeetingId) return;
      setScopedCopy({
        meetingId: reqMeetingId,
        answer: reqAnswer,
        filter: reqFilter,
        state: ok ? 'copied' : 'failed',
      });
    };
    try {
      void Promise.resolve(copyDeliveryText(text)).then(settle, () => settle(false));
    } catch {
      settle(false);
    }
  };

  const totalEstimateTokens = status.estimate ? status.estimate.inputTokens + status.estimate.outputTokens : null;
  // What the answer says about what was read, when there is one; the status before that.
  const skipped = answer ? answer.skipped : status.skipped;
  const more = answer ? answer.more : status.more;
  const read = answer ? answer.checked : status.lines;
  return (
    <div className="space-y-3" data-testid="share-check-body">
      <div className="space-y-1">
        <p className="text-xs text-muted-foreground">{t('desc')}</p>
        <p className="text-xs text-muted-foreground" data-testid="share-check-lines">
          {t('linesRead', { count: String(read) })}
        </p>
        {skipped > 0 && (
          <p className="text-xs text-muted-foreground" data-testid="share-check-skipped">
            {t('skipped', { count: String(skipped) })}
          </p>
        )}
        {more && (
          <p className="text-xs text-muted-foreground" data-testid="share-check-more">
            {t('more', { count: String(read) })}
          </p>
        )}
        <p className="text-xs text-muted-foreground" data-testid="share-check-not-checked">
          {t('notChecked')}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" className="max-md:min-h-11" loading={running} disabled={running} onClick={onRun} data-testid="share-check-run">
          {answer ? t('again') : t('run')}
        </Button>
        {status.estimate && totalEstimateTokens !== null && (
          <span className="text-xs text-muted-foreground" data-testid="share-check-estimate">
            {status.estimate.cost !== null
              ? t('estimateCost', { tokens: f.number(totalEstimateTokens), cost: f.aiAmount(status.estimate.cost) })
              : t('estimateTokens', { tokens: f.number(totalEstimateTokens) })}
          </span>
        )}
      </div>
      <div role="status" aria-live="polite" className="space-y-1 empty:sr-only" data-testid="share-check-status">
        {running && <p className="text-xs text-muted-foreground">{t('running')}</p>}
        {!running && answer?.state === 'failed' && (
          <div className="space-y-1" data-testid="share-check-failed">
            <p className="text-sm text-foreground">{t('failed')}</p>
            <p className="text-xs text-muted-foreground" data-testid="share-check-code">
              {t(`codes.${shareCheckRunCodeOf(answer.errorCode)}`)}
            </p>
          </div>
        )}
        {!running && answer?.state === 'checked' && answer.flags.length === 0 && (
          <p className="text-sm text-foreground" data-testid="share-check-none">
            {t('none')}
          </p>
        )}
        {!running && answer?.state === 'checked' && answer.flags.length > 0 && (
          <p className="text-sm font-medium text-foreground">{t('flagged', { count: String(answer.flags.length) })}</p>
        )}
      </div>
      {error !== null && <ErrorText>{error}</ErrorText>}
      {!running && answer?.state === 'checked' && answer.flags.length > 0 && (
        <div className="space-y-2" data-testid="share-check-flags">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('workbench.filterLabel')} data-testid="share-check-filters">
              <Button
                type="button"
                size="sm"
                variant={activeFilter === 'all' ? 'default' : 'outline'}
                aria-pressed={activeFilter === 'all'}
                className="max-md:min-h-11"
                onClick={() => handleFilterChange('all')}
                data-testid="share-check-filter-all"
              >
                {t('workbench.filterAll', { count: String(counts.all) })}
              </Button>
              {categories.map((category) => (
                <Button
                  key={category}
                  type="button"
                  size="sm"
                  variant={activeFilter === category ? 'default' : 'outline'}
                  aria-pressed={activeFilter === category}
                  className="max-md:min-h-11"
                  onClick={() => handleFilterChange(category)}
                  data-testid={`share-check-filter-${category}`}
                >
                  {t('workbench.filterCategory', { label: t(`categories.${category}`), count: String(counts[category]) })}
                </Button>
              ))}
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              loading={copying}
              disabled={visibleFlags.length === 0 || copying}
              onClick={handleCopyFlags}
              data-testid="share-check-copy"
            >
              {t('workbench.copy')}
            </Button>
          </div>
          {visibleFlags.length === 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="share-check-filter-empty">
              {t('workbench.filterEmpty')}
            </p>
          ) : (
            <ul className="space-y-2">
              {visibleFlags.map((flag, index) => (
                <li
                  key={`${flag.n}-${flag.kind}-${flag.category}-${index}`}
                  className="rounded-md border bg-muted/30 p-2 text-sm"
                  data-testid="share-check-flag"
                >
                  <p className="text-xs text-muted-foreground">
                    {t('line', { n: String(flag.n) })} · {t(`kinds.${flag.kind}`)} · <span className="font-medium text-foreground">{t(`categories.${flag.category}`)}</span>
                  </p>
                  <p className="whitespace-pre-wrap break-words">{flag.text}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {!running && answer?.state === 'checked' && (
        <p className="text-xs text-muted-foreground" data-testid="share-check-note">
          {t('checkedNote', { checked: String(answer.checked) })}
        </p>
      )}
      <div role="status" aria-live="polite" className="text-xs text-muted-foreground empty:sr-only" data-testid="share-check-copy-status">
        {activeCopyState === 'copied' && t('workbench.copied')}
        {activeCopyState === 'failed' && t('workbench.copyFailed')}
      </div>
    </div>
  );
}

interface ShareCheckRunVars {
  reqMeetingId: string;
  reqOrg: string;
  reqScope: string;
  reqEpoch: number;
}

interface ShareCheckRunState {
  scopeKey: string;
  epoch: number;
  running: boolean;
  answer: ShareCheckAnswer | undefined;
  error: unknown;
}

/** The check on a share tab, for the recorder of a meeting with published minutes (nothing is shown to anyone else, or without AI). */
export function MeetingShareCheck({ meetingId }: { meetingId: string }) {
  const t = useTranslations('meetings.shareCheck');
  const headingId = useId();
  const currentOrg = currentOrgOf();
  const scopeKey = scopeOf(meetingId, currentOrg);

  const mountedRef = useRef(true);
  const activeScopeRef = useRef(scopeKey);
  const epochRef = useRef(0);
  const inFlightRef = useRef(false);
  const [runState, setRunState] = useState<ShareCheckRunState | null>(null);

  const statusQuery = useQuery({ ...orpc.meetings.shareCheck.status.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  const run = useMutation({
    mutationFn: (vars: ShareCheckRunVars) => orpc.meetings.shareCheck.write.call({ meetingId: vars.reqMeetingId }),
    onSuccess: (answer, vars) => {
      if (
        !mountedRef.current ||
        activeScopeRef.current !== vars.reqScope ||
        currentOrgOf() !== vars.reqOrg ||
        epochRef.current !== vars.reqEpoch
      ) {
        return;
      }
      setRunState({
        scopeKey: vars.reqScope,
        epoch: vars.reqEpoch,
        running: false,
        answer,
        error: null,
      });
      if (answer.state === 'failed' && answer.errorCode !== null && TERMINAL_FAILED_ANSWER_CODES.has(answer.errorCode)) {
        void queryClient.invalidateQueries({
          queryKey: orpc.meetings.shareCheck.status.key({ input: { meetingId: vars.reqMeetingId } }),
        });
      }
    },
    onError: (err, vars) => {
      if (
        !mountedRef.current ||
        activeScopeRef.current !== vars.reqScope ||
        currentOrgOf() !== vars.reqOrg ||
        epochRef.current !== vars.reqEpoch
      ) {
        return;
      }
      setRunState({
        scopeKey: vars.reqScope,
        epoch: vars.reqEpoch,
        running: false,
        answer: undefined,
        error: err,
      });
      if (isTerminalShareCheckThrownError(err)) {
        void queryClient.invalidateQueries({
          queryKey: orpc.meetings.shareCheck.status.key({ input: { meetingId: vars.reqMeetingId } }),
        });
      }
    },
    onSettled: (_data, _error, vars) => {
      if (vars.reqEpoch !== epochRef.current || vars.reqScope !== activeScopeRef.current) return;
      inFlightRef.current = false;
      if (!mountedRef.current) return;
      if (currentOrgOf() !== vars.reqOrg) {
        setRunState((prev) => (prev && prev.scopeKey === vars.reqScope && prev.epoch === vars.reqEpoch ? null : prev));
        return;
      }
      setRunState((prev) =>
        prev && prev.scopeKey === vars.reqScope && prev.epoch === vars.reqEpoch && prev.running
          ? { ...prev, running: false }
          : prev,
      );
    },
  });

  const resetRunRef = useRef(run.reset);
  useEffect(() => {
    resetRunRef.current = run.reset;
  }, [run.reset]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      inFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (activeScopeRef.current === scopeKey) return;
    activeScopeRef.current = scopeKey;
    epochRef.current += 1;
    inFlightRef.current = false;
    setRunState(null);
    resetRunRef.current();
  }, [scopeKey]);

  const status = statusQuery.data && statusQuery.data.meetingId === meetingId ? statusQuery.data : undefined;
  // Not the recorder, nothing published or nothing left to read, AI off, paused or out of budget, or the status cannot be read: no section, and the share works as before.
  if (!status || !status.ready || !status.available) return null;

  const runMatches = runState !== null && runState.scopeKey === scopeKey;
  const handleRun = () => {
    const reqOrg = currentOrgOf();
    const reqScope = scopeOf(meetingId, reqOrg);
    if (activeScopeRef.current !== reqScope) {
      activeScopeRef.current = reqScope;
      inFlightRef.current = false;
    }
    if (!mountedRef.current || inFlightRef.current) return;
    const reqEpoch = epochRef.current + 1;
    epochRef.current = reqEpoch;
    inFlightRef.current = true;
    setRunState({
      scopeKey: reqScope,
      epoch: reqEpoch,
      running: true,
      answer: undefined,
      error: null,
    });
    run.mutate({ reqMeetingId: meetingId, reqOrg, reqScope, reqEpoch });
  };

  return (
    <section className="space-y-2 rounded-lg border p-3" aria-labelledby={headingId} data-testid="meeting-share-check">
      <h3 id={headingId} className="text-sm font-medium text-foreground">
        {t('title')}
      </h3>
      <ShareCheckBody
        key={scopeKey}
        status={status}
        answer={runMatches ? runState.answer : undefined}
        running={runMatches && runState.running}
        error={runMatches && runState.error ? errorMessage(runState.error) : null}
        onRun={handleRun}
      />
    </section>
  );
}
