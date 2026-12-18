// SPDX-License-Identifier: AGPL-3.0-only
// "Kiểm tra trước khi chia sẻ ra ngoài" (#9049): on the share-link tab and the follow-up mail tab, the recorder can have their own coworker point at the lines of the PUBLISHED minutes an outsider should probably
// not read. The coworker writes no text: the screen shows the published line next to a fixed label of this app (never a judgment of a person), and says plainly that "nothing found" is not "safe".
//   - shown only to the recorder of a meeting with published minutes, with AI on and the budget not spent; with AI off the share tabs work exactly as before;
//   - a failed or unreadable answer says "could not check", never "nothing found";
//   - nothing is stored or sent, and the check never blocks the share.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { ShareCheckAnswer, ShareCheckStatus } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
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
const COPY_FEEDBACK_MS = 4000;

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
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<ShareCheckCategoryFilter>('all');
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');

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
    scopeRef.current = status.meetingId;
    setCategoryFilter('all');
    copySeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyState('idle');
  }, [status.meetingId, answer]);

  const sameMeeting = scopeRef.current === status.meetingId;
  const flags = answer?.state === 'checked' ? answer.flags : [];
  const counts = countShareCheckFlagsByCategory(flags);
  const categories = presentShareCheckCategories(flags);
  const activeFilter: ShareCheckCategoryFilter = sameMeeting ? categoryFilter : 'all';
  const activeCopyState = sameMeeting ? copyState : 'idle';
  const visibleFlags = filterShareCheckFlags(flags, activeFilter);

  const handleCopyFlags = () => {
    if (visibleFlags.length === 0) return;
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
    const settle = (ok: boolean) => {
      if (!mountedRef.current || copySeqRef.current !== seq || scopeRef.current !== reqMeetingId) return;
      setCopyState(ok ? 'copied' : 'failed');
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current && copySeqRef.current === seq && scopeRef.current === reqMeetingId) {
          setCopyState('idle');
        }
      }, COPY_FEEDBACK_MS);
    };
    void copyDeliveryText(text).then(settle, () => settle(false));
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
      <div role="status" aria-live="polite" className="space-y-2 empty:hidden">
        {running && <p className="text-xs text-muted-foreground">{t('running')}</p>}
        {error !== null && <ErrorText>{error}</ErrorText>}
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
          <div className="space-y-2" data-testid="share-check-flags">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-medium text-foreground">{t('flagged', { count: String(answer.flags.length) })}</p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11"
                disabled={visibleFlags.length === 0}
                onClick={handleCopyFlags}
                data-testid="share-check-copy"
              >
                {t('workbench.copy')}
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('workbench.filterLabel')} data-testid="share-check-filters">
              <Button
                type="button"
                size="sm"
                variant={activeFilter === 'all' ? 'default' : 'outline'}
                aria-pressed={activeFilter === 'all'}
                className="max-md:min-h-11"
                onClick={() => setCategoryFilter('all')}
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
                  onClick={() => setCategoryFilter(category)}
                  data-testid={`share-check-filter-${category}`}
                >
                  {t('workbench.filterCategory', { label: t(`categories.${category}`), count: String(counts[category]) })}
                </Button>
              ))}
            </div>
            {visibleFlags.length === 0 ? (
              <p className="text-xs text-muted-foreground" data-testid="share-check-filter-empty">
                {t('workbench.filterEmpty')}
              </p>
            ) : (
              <ul className="space-y-2">
                {visibleFlags.map((flag) => (
                  <li key={flag.n} className="rounded-md border bg-muted/30 p-2 text-sm" data-testid="share-check-flag">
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
      </div>
      <div role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="share-check-copy-status">
        {activeCopyState === 'copied' && t('workbench.copied')}
        {activeCopyState === 'failed' && t('workbench.copyFailed')}
      </div>
    </div>
  );
}

interface ShareCheckRunVars {
  reqMeetingId: string;
  reqEpoch: number;
}

/** The check on a share tab, for the recorder of a meeting with published minutes (nothing is shown to anyone else, or without AI). */
export function MeetingShareCheck({ meetingId }: { meetingId: string }) {
  const t = useTranslations('meetings.shareCheck');
  const scopeRef = useRef(meetingId);
  const epochRef = useRef(0);
  const [epoch, setEpoch] = useState(0);
  const statusQuery = useQuery({ ...orpc.meetings.shareCheck.status.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  const run = useMutation({
    mutationFn: (vars: ShareCheckRunVars) => orpc.meetings.shareCheck.write.call({ meetingId: vars.reqMeetingId }),
  });

  useEffect(() => {
    if (scopeRef.current === meetingId) return;
    scopeRef.current = meetingId;
    epochRef.current += 1;
    setEpoch(epochRef.current);
    run.reset();
  }, [meetingId, run.reset]);

  const status = statusQuery.data && statusQuery.data.meetingId === meetingId ? statusQuery.data : undefined;
  // Not the recorder, nothing published or nothing left to read, AI off, paused or out of budget, or the status cannot be read: no section, and the share works as before.
  if (!status || !status.ready || !status.available) return null;
  const runMatches =
    scopeRef.current === meetingId &&
    run.variables?.reqMeetingId === meetingId &&
    run.variables?.reqEpoch === epoch;
  return (
    <section className="space-y-2 rounded-lg border p-3" aria-label={t('title')} data-testid="meeting-share-check">
      <h3 className="text-sm font-medium text-foreground">{t('title')}</h3>
      <ShareCheckBody
        key={meetingId}
        status={status}
        answer={runMatches ? run.data : undefined}
        running={runMatches && run.isPending}
        error={runMatches && run.error ? errorMessage(run.error) : null}
        onRun={() => {
          const nextEpoch = epochRef.current + 1;
          epochRef.current = nextEpoch;
          setEpoch(nextEpoch);
          run.mutate({ reqMeetingId: meetingId, reqEpoch: nextEpoch });
        }}
      />
    </section>
  );
}
