// SPDX-License-Identifier: AGPL-3.0-only
// "Cuộc họp đã bàn đủ chưa?" (#3959): after a meeting with a transcript, the recorder sees the agenda it was meant to follow (the open items of the previous meeting of its series, which code reads and which work with
// AI off, plus up to eight lines the recorder types here) and may click once to have their own Vy compare it with the transcript. For each agenda line the answer is "covered", with the transcript lines (their time and
// words) that show it, or "not heard". Code checked every claim before it got here: a "covered" line cites transcript lines that exist, and one without such a line was already turned into "not heard". There is no
// score and nothing about a person; the answer lives only in this component's state and is never stored. A cited line opens the transcript at its time.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { ADHERENCE_AGENDA_MAX, ADHERENCE_LINE_CHARS, ADHERENCE_TYPED_MAX, type AdherenceAnswer, type AdherenceStatus } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from './ui.tsx';
import { askBlocked } from './meeting-ask.tsx';
import { AiActionButton } from './ai-action-button.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { clock } from './meeting-transcript.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import {
  ADHERENCE_FILTERS,
  copyAnalysisText,
  filterAdherenceItems,
  formatAdherenceReportPlainText,
  formatUncoveredAgendaPlainText,
  summarizeAdherence,
  type AdherenceFilter,
} from '../lib/meeting-analysis-workbench.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

// Reading the agenda is a sensitive read that leaves an audit row: no refetch on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;
const KNOWN_FAILURES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'ADHERENCE_TIMEOUT', 'ADHERENCE_FAILED', 'ADHERENCE_UNPARSABLE', 'ADHERENCE_TOO_LONG', 'ADHERENCE_NOTHING', 'ADHERENCE_BUSY'] as const;

// How a fixed code of a failed answer reads: the codes this screen knows, else the general words.
export function adherenceFailureKey(code: string | null): (typeof KNOWN_FAILURES)[number] | 'default' {
  return (KNOWN_FAILURES as readonly string[]).includes(code ?? '') ? (code as (typeof KNOWN_FAILURES)[number]) : 'default';
}

const LINE_BREAK_RE = /\r\n|\r|\n|\u2028|\u2029/u;
const INVISIBLE_FORMAT_RE = /\u200B|\u200C|\u200D|\u2060|\uFEFF/gu;
const EDGE_INVISIBLE_OR_SPACE_RE = /^(?:\s|\u200B|\u200C|\u200D|\u2060|\uFEFF)+|(?:\s|\u200B|\u200C|\u200D|\u2060|\uFEFF)+$/gu;

const nonEmptyLines = (text: string): string[] =>
  text
    .split(LINE_BREAK_RE)
    .map((line) => {
      const trimmed = line.replace(EDGE_INVISIBLE_OR_SPACE_RE, '');
      if (trimmed.replace(INVISIBLE_FORMAT_RE, '').trim() === '') return '';
      return Array.from(trimmed).slice(0, ADHERENCE_LINE_CHARS).join('').replace(EDGE_INVISIBLE_OR_SPACE_RE, '');
    })
    .filter((line) => line.replace(INVISIBLE_FORMAT_RE, '').trim() !== '');

function clampNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const floored = Math.floor(value);
  return floored > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : floored;
}

function safeEstimateTokens(estimate: AdherenceStatus['estimate']): number | null {
  if (!estimate) return null;
  return clampNonNegativeInt(clampNonNegativeInt(estimate.inputTokens) + clampNonNegativeInt(estimate.outputTokens));
}

function safeSeekSeconds(seconds: number): number {
  return Number.isFinite(seconds) && seconds >= 0 ? Math.floor(seconds) : 0;
}

/** The lines the recorder typed, as they are sent: one per line, trimmed, empty ones dropped, each cut at the limit, at most eight. */
export function typedLines(text: string): string[] {
  return nonEmptyLines(text).slice(0, ADHERENCE_TYPED_MAX);
}

/** Whether more lines were typed than are sent (the ninth and the rest are left out), so the box can say so. */
export const typedOverflow = (text: string): boolean => nonEmptyLines(text).length > ADHERENCE_TYPED_MAX;

// The server's reason with the recorder's own one folded into "off" (only the recorder is shown this card), in the shape the shared blocked text knows.
const asAsk = (status: AdherenceStatus) => ({ enabled: status.enabled, reason: status.reason === 'not_recorder' ? ('off' as const) : status.reason });

interface MeetingAdherenceProps {
  meetingId: string;
  isRecorder: boolean;
  onJump: (seconds: number) => void;
  redactedEpoch?: number;
}

interface CheckVars {
  meetingId: string;
  typed: string[];
  scope: string;
  epoch: number;
}

// Keyed by `meetingId` so typed agenda text and private Vy check results reset cleanly when navigating between meetings.
export function MeetingAdherence(props: MeetingAdherenceProps) {
  return <MeetingAdherenceInner key={props.meetingId} {...props} />;
}

function MeetingAdherenceInner({ meetingId, isRecorder, onJump, redactedEpoch = 0 }: MeetingAdherenceProps) {
  const t = useTranslations('meetings.adherence');
  const [text, setText] = useState('');
  const agenda = useQuery({ ...orpc.meetings.adherence.agenda.queryOptions({ input: { meetingId } }), ...READ_ONCE, enabled: isRecorder });
  const data = agenda.data && agenda.data.meetingId === meetingId ? agenda.data : undefined;
  // No card for a reader, and none while there is no transcript to check against.
  if (!isRecorder || !data || data.transcriptLines === 0) return null;
  const typed = typedLines(text);
  const lines = typed.length + data.items.length;
  return (
    <Card data-testid="meeting-adherence">
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="text-base font-medium">{t('title')}</CardTitle>
        <CardDescription className="text-xs text-muted-foreground">{t('intro')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {data.items.length > 0 && (
          <div className="space-y-1" data-testid="adherence-open-items">
            <p className="text-sm font-medium">{data.previous ? t('fromPrevious', { title: data.previous.title }) : t('fromSeries')}</p>
            <ul className="list-disc space-y-1 pl-5 text-sm">
              {data.items.map((item, index) => (
                <li key={index}>{item.text}</li>
              ))}
            </ul>
          </div>
        )}
        <div className="space-y-1">
          <label htmlFor="adherence-typed" className="text-sm font-medium">
            {t('typedLabel', { max: String(ADHERENCE_TYPED_MAX) })}
          </label>
          <Textarea id="adherence-typed" value={text} onChange={(event) => setText(event.target.value)} rows={3} placeholder={t('typedPlaceholder')} aria-describedby="adherence-typed-hint" data-testid="adherence-typed" />
          <p id="adherence-typed-hint" className="text-xs text-muted-foreground">{t('typedHint', { chars: String(ADHERENCE_LINE_CHARS) })}</p>
          {/* Always in the page, filled when more than eight lines are typed: a status inserted with its text is often not announced (WCAG 4.1.3). */}
          <p className="text-xs text-muted-foreground empty:hidden" role="status" data-testid="adherence-typed-overflow-status">
            {typedOverflow(text) ? t('typedOverflow', { max: String(ADHERENCE_TYPED_MAX) }) : ''}
          </p>
        </div>
        {/* The cap is said before the click, not only after it (#7452): a check compares twelve lines, the typed ones first and then the open items; the exact count is on the answer. */}
        {lines + (data.omitted ?? 0) > ADHERENCE_AGENDA_MAX && (
          <p className="text-xs text-muted-foreground" data-testid="adherence-cap-notice">{t('capNotice', { max: String(ADHERENCE_AGENDA_MAX) })}</p>
        )}
        {lines === 0 && <p className="text-xs text-muted-foreground" data-testid="adherence-no-agenda">{t('noAgenda')}</p>}
        {!data.transcriptFits && <p className="text-xs text-muted-foreground" data-testid="adherence-too-long">{t('transcriptTooLong')}</p>}
        {/* Keyed by meeting, redaction epoch, and typed lines: stale Vy answers clear on switch, edit, or draft redaction while preserving typed lines on the same meeting. */}
        <Vy key={`${meetingId}:${redactedEpoch}:${typed.join('\n')}`} meetingId={meetingId} typed={typed} ready={lines > 0 && data.transcriptFits} onJump={onJump} />
      </CardContent>
    </Card>
  );
}

// The click: absent when AI is off (no model, the deployment's switch, no right to work with Vy), so the agenda above is the whole card.
function Vy({ meetingId, typed, ready, onJump }: { meetingId: string; typed: string[]; ready: boolean; onJump: (seconds: number) => void }) {
  const t = useTranslations('meetings.adherence');
  const ask = useTranslations('meetings.ask');
  const f = useFormat();
  const queryClient = useQueryClient();
  const status = useQuery({ ...orpc.meetings.adherence.status.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  const ai = useAiAvailability('meetings');
  const blockedId = useId();
  const scope = `${meetingId}:${typed.join('\n')}`;

  const statusData = status.data && status.data.meetingId === meetingId ? status.data : undefined;
  const blocked = statusData ? askBlocked(asAsk(statusData), ai.status) : null;
  const visible = statusData !== undefined && blocked !== 'off' && blocked !== 'noModel';

  const mountedRef = useRef(true);
  const meetingIdRef = useRef(meetingId);
  const scopeRef = useRef(scope);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const prevVisibleRef = useRef(visible);
  const runEpochRef = useRef(0);
  const inFlightRef = useRef(false);

  const [prevScope, setPrevScope] = useState(scope);
  const [settled, setSettled] = useState<{ scope: string; answer: AdherenceAnswer; epoch: number } | null>(null);
  const [runError, setRunError] = useState<{ scope: string; error: unknown } | null>(null);
  const [isRunning, setIsRunning] = useState(false);

  const check = useMutation<AdherenceAnswer, unknown, CheckVars>({
    mutationFn: ({ meetingId: targetMeetingId, typed: targetTyped }): Promise<AdherenceAnswer> =>
      orpc.meetings.adherence.check.call({ meetingId: targetMeetingId, typed: targetTyped }),
    onSuccess: (data, vars) => {
      if (!mountedRef.current || !visibleRef.current || meetingIdRef.current !== vars.meetingId || scopeRef.current !== vars.scope || runEpochRef.current !== vars.epoch) return;
      setSettled({ scope: vars.scope, answer: data, epoch: vars.epoch });
      setRunError(null);
    },
    onError: (err, vars) => {
      if (!mountedRef.current || !visibleRef.current || meetingIdRef.current !== vars.meetingId || scopeRef.current !== vars.scope || runEpochRef.current !== vars.epoch) return;
      setSettled(null);
      setRunError({ scope: vars.scope, error: err });
    },
    onSettled: (_data, _error, vars) => {
      if (meetingIdRef.current === vars.meetingId && scopeRef.current === vars.scope && runEpochRef.current === vars.epoch) {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setIsRunning(false);
          void queryClient.invalidateQueries({
            queryKey: orpc.meetings.adherence.status.queryOptions({ input: { meetingId: vars.meetingId } }).queryKey,
          });
          void queryClient.invalidateQueries({ queryKey: orpc.ai.meter.key() });
        }
      }
    },
  });

  const checkResetRef = useRef(check.reset);
  useEffect(() => {
    checkResetRef.current = check.reset;
  }, [check.reset]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runEpochRef.current += 1;
      inFlightRef.current = false;
    };
  }, []);

  if (prevScope !== scope) {
    setPrevScope(scope);
    setSettled(null);
    setRunError(null);
    setIsRunning(false);
  }

  useEffect(() => {
    if (scopeRef.current === scope && meetingIdRef.current === meetingId) return;
    meetingIdRef.current = meetingId;
    scopeRef.current = scope;
    runEpochRef.current += 1;
    inFlightRef.current = false;
    setSettled(null);
    setRunError(null);
    setIsRunning(false);
    checkResetRef.current();
  }, [meetingId, scope]);

  useEffect(() => {
    const wasVisible = prevVisibleRef.current;
    prevVisibleRef.current = visible;
    if (wasVisible && !visible) {
      runEpochRef.current += 1;
      inFlightRef.current = false;
      setSettled(null);
      setRunError(null);
      setIsRunning(false);
      checkResetRef.current();
    }
  }, [visible]);

  if (!visible || !statusData) return null;

  const activePending = isRunning && prevScope === scope;
  const activeError = runError !== null && runError.scope === scope ? runError : null;
  const activeSettled = settled !== null && settled.scope === scope ? settled : null;
  const cost = statusData.estimate?.cost ?? null;
  const tokens = safeEstimateTokens(statusData.estimate);

  const handleCheck = () => {
    if (!mountedRef.current || !visibleRef.current || !ready || blocked !== null) return;
    if (scopeRef.current !== scope || meetingIdRef.current !== meetingId) {
      meetingIdRef.current = meetingId;
      scopeRef.current = scope;
      runEpochRef.current += 1;
      inFlightRef.current = false;
    }
    if (inFlightRef.current || activePending) return;
    inFlightRef.current = true;
    const epoch = ++runEpochRef.current;
    setSettled(null);
    setRunError(null);
    setIsRunning(true);
    check.mutate({ meetingId, typed: [...typed], scope, epoch });
  };

  return (
    <div className="space-y-2 border-t border-border pt-3" data-testid="adherence-vy">
      <div className="flex flex-wrap items-center gap-2">
        <AiActionButton
          size="sm"
          variant="outline"
          className="max-md:min-h-11"
          loading={activePending}
          disabled={!ready || activePending}
          blockedReason={blocked !== null ? ask(`blocked.${blocked}`) : null}
          blockedReasonId={blockedId}
          onClick={handleCheck}
          data-testid="adherence-check"
        >
          {t('submit')}
        </AiActionButton>
        {blocked !== null && (
          <span className="text-xs text-muted-foreground" role="status" id={blockedId} data-testid="adherence-blocked">
            {ask(`blocked.${blocked}`)}
          </span>
        )}
        {blocked === null && cost !== null && <span className="text-xs text-muted-foreground">{t('estimate', { cost: f.aiAmount(cost) })}</span>}
        {blocked === null && cost === null && tokens !== null && <span className="text-xs text-muted-foreground">{t('estimateTokens', { tokens: f.number(tokens) })}</span>}
      </div>
      <div aria-live="polite" aria-busy={activePending} className="space-y-2">
        {activePending && (
          <p role="status" className="text-xs" data-testid="adherence-running">
            {t('running')}
          </p>
        )}
      </div>
      {activeError !== null && (
        <div data-testid="adherence-error">
          <ErrorText>{errorMessage(activeError.error)}</ErrorText>
        </div>
      )}
      {activeSettled !== null && <AdherenceResult key={activeSettled.epoch} answer={activeSettled.answer} onJump={onJump} />}
    </div>
  );
}

// The answer from the server's answer alone: each agenda line as it was given with "covered" and the transcript lines it cites, or "not heard"; or "nothing to check", or the fixed words of a failure.
export function AdherenceResult({ answer, onJump }: { answer: AdherenceAnswer; onJump: (seconds: number) => void }) {
  const [tracked, setTracked] = useState<{ answer: AdherenceAnswer; gen: number }>({ answer, gen: 0 });
  if (tracked.answer !== answer) {
    setTracked({ answer, gen: tracked.gen + 1 });
  }
  return <AdherenceResultBody key={tracked.gen} answer={answer} onJump={onJump} />;
}

function AdherenceResultBody({ answer, onJump }: { answer: AdherenceAnswer; onJump: (seconds: number) => void }) {
  const t = useTranslations('meetings.adherence');
  const [filter, setFilter] = useState<AdherenceFilter>('all');
  const mountedRef = useRef(true);
  const copySeqRef = useRef(0);
  const copyKindRef = useRef<{ seq: number; kind: 'report' | 'uncovered' }>({ seq: 0, kind: 'report' });
  const [settledCopyKind, setSettledCopyKind] = useState<'report' | 'uncovered'>('report');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
    };
  }, []);

  const copyWithKind = useCallback(async (text: string) => {
    const { seq, kind } = copyKindRef.current;
    const ok = await copyAnalysisText(text);
    if (ok && mountedRef.current && copySeqRef.current === seq) {
      setSettledCopyKind(kind);
    }
    return ok;
  }, []);
  const copy = useCopyFeedback(copyWithKind);
  const safeClock = (seconds: number): string => clock(safeSeekSeconds(seconds));

  if (answer.state === 'checked') {
    const summary = summarizeAdherence(answer.items);
    const visibleItems = filterAdherenceItems(answer.items, filter);
    const filterCounts: Record<AdherenceFilter, number> = {
      all: summary.total,
      notHeard: summary.notHeard,
      covered: summary.covered,
    };
    const summaryLine = t('workbench.summary', {
      covered: String(summary.covered),
      total: String(summary.total),
      notHeard: String(summary.notHeard),
    });

    const handleFilterChange = (kind: AdherenceFilter) => {
      if (kind === filter) return;
      copySeqRef.current += 1;
      copy.reset();
      setFilter(kind);
    };

    const handleCopyReport = () => {
      if (visibleItems.length === 0) return;
      const seq = ++copySeqRef.current;
      copyKindRef.current = { seq, kind: 'report' };
      const plainText = formatAdherenceReportPlainText(visibleItems, safeClock, {
        title: t('title'),
        summary: summaryLine,
        covered: t('covered'),
        notHeard: t('notHeard'),
      });
      copy.run(plainText);
    };

    const handleCopyUncovered = () => {
      if (summary.notHeard === 0) return;
      const seq = ++copySeqRef.current;
      copyKindRef.current = { seq, kind: 'uncovered' };
      const plainText = formatUncoveredAgendaPlainText(answer.items, {
        title: t('workbench.uncoveredTitle'),
      });
      copy.run(plainText);
    };

    return (
      <div className="space-y-3 rounded-lg border border-border bg-card p-3" data-testid="adherence-answer">
        <p className="text-sm font-semibold">{t('answerTitle')}</p>
        <div className="space-y-2 border-b border-border pb-3" data-testid="adherence-workbench">
          <p className="rounded bg-muted px-2.5 py-1.5 text-xs text-foreground tabular-nums" data-testid="adherence-coverage-summary">
            {summaryLine}
          </p>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('workbench.filterLabel')}>
              {ADHERENCE_FILTERS.map((kind) => {
                const pressed = filter === kind;
                return (
                  <Button
                    key={kind}
                    type="button"
                    size="sm"
                    variant={pressed ? 'default' : 'outline'}
                    aria-pressed={pressed}
                    className="max-md:min-h-11 tabular-nums focus-visible:ring-2"
                    onClick={() => handleFilterChange(kind)}
                    data-testid={`adherence-filter-${kind}`}
                  >
                    {t(`workbench.filters.${kind}`, { count: String(filterCounts[kind]) })}
                  </Button>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11 focus-visible:ring-2"
                disabled={visibleItems.length === 0}
                onClick={handleCopyReport}
                data-testid="adherence-copy-report"
              >
                {t('workbench.copyReport')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11 focus-visible:ring-2"
                disabled={summary.notHeard === 0}
                onClick={handleCopyUncovered}
                data-testid="adherence-copy-uncovered"
              >
                {t('workbench.copyUncovered')}
              </Button>
            </div>
          </div>
          <p role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="adherence-copy-status">
            {copy.state === 'copied'
              ? settledCopyKind === 'uncovered'
                ? t('workbench.copiedUncovered')
                : t('workbench.copiedReport')
              : copy.state === 'failed'
                ? t('workbench.copyFailed')
                : ''}
          </p>
        </div>
        {visibleItems.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="adherence-empty-filter">
            {t('workbench.emptyFilter')}
          </p>
        ) : (
          <ol className="space-y-3">
            {visibleItems.map((item) => (
              <li key={item.n} className="space-y-1" data-testid="adherence-item">
                <p className="flex flex-wrap items-baseline gap-2 text-sm">
                  <Badge variant={item.covered ? 'secondary' : 'outline'} data-testid={item.covered ? 'adherence-covered' : 'adherence-not-heard'}>
                    {item.covered ? t('covered') : t('notHeard')}
                  </Badge>
                  <span>{item.text}</span>
                </p>
                {item.cites.length > 0 && (
                  <ul className="space-y-1 pl-2">
                    {item.cites.map((cite) => (
                      <li key={cite.n}>
                        <button
                          type="button"
                          className="flex w-full items-baseline gap-3 rounded px-1 py-1 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 max-md:items-center"
                          title={t('jump')}
                          onClick={() => onJump(safeSeekSeconds(cite.startSeconds))}
                        >
                          <span className="font-mono text-xs text-muted-foreground">{safeClock(cite.startSeconds)}</span>
                          <span className="text-xs">{cite.text}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ol>
        )}
        {answer.omitted !== undefined && <p className="text-xs text-muted-foreground" data-testid="adherence-omitted">{t('omitted', { count: String(answer.omitted), max: String(ADHERENCE_AGENDA_MAX) })}</p>}
        {answer.dropped > 0 && <p className="text-xs text-muted-foreground">{t('dropped', { count: String(answer.dropped) })}</p>}
        <p className="text-xs text-muted-foreground">{t('private')}</p>
      </div>
    );
  }
  if (answer.state === 'failed') {
    return (
      <div data-testid="adherence-failed">
        <ErrorText>{`${t('failed')} ${t(`codes.${adherenceFailureKey(answer.errorCode)}`)}`}</ErrorText>
      </div>
    );
  }
  return (
    <p className="text-sm text-muted-foreground" data-testid="adherence-none">
      {t(`nothing.${answer.reason ?? 'no_agenda'}`)}
    </p>
  );
}
