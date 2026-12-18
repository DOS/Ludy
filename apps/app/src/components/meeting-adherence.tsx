// SPDX-License-Identifier: AGPL-3.0-only
// "Cuộc họp đã bàn đủ chưa?" (#3959): after a meeting with a transcript, the recorder sees the agenda it was meant to follow (the open items of the previous meeting of its series, which code reads and which work with
// AI off, plus up to eight lines the recorder types here) and may click once to have their own Vy compare it with the transcript. For each agenda line the answer is "covered", with the transcript lines (their time and
// words) that show it, or "not heard". Code checked every claim before it got here: a "covered" line cites transcript lines that exist, and one without such a line was already turned into "not heard". There is no
// score and nothing about a person; the answer lives only in this component's state and is never stored. A cited line opens the transcript at its time.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useCallback, useId, useRef, useState } from 'react';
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

const nonEmptyLines = (text: string): string[] =>
  text
    .split(/\r?\n/u)
    .map((line) => Array.from(line.trim()).slice(0, ADHERENCE_LINE_CHARS).join(''))
    .filter((line) => line !== '');

/** The lines the recorder typed, as they are sent: one per line, trimmed, empty ones dropped, each cut at the limit, at most eight. */
export function typedLines(text: string): string[] {
  return nonEmptyLines(text).slice(0, ADHERENCE_TYPED_MAX);
}

/** Whether more lines were typed than are sent (the ninth and the rest are left out), so the box can say so. */
export const typedOverflow = (text: string): boolean => nonEmptyLines(text).length > ADHERENCE_TYPED_MAX;

// The server's reason with the recorder's own one folded into "off" (only the recorder is shown this card), in the shape the shared blocked text knows.
const asAsk = (status: AdherenceStatus) => ({ enabled: status.enabled, reason: status.reason === 'not_recorder' ? ('off' as const) : status.reason });

export function MeetingAdherence({ meetingId, isRecorder, onJump, redactedEpoch = 0 }: { meetingId: string; isRecorder: boolean; onJump: (seconds: number) => void; redactedEpoch?: number }) {
  const t = useTranslations('meetings.adherence');
  const [text, setText] = useState('');
  const agenda = useQuery({ ...orpc.meetings.adherence.agenda.queryOptions({ input: { meetingId } }), ...READ_ONCE, enabled: isRecorder });
  const data = agenda.data;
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
        {/* Keyed by the typed lines and redaction epoch: stale Vy answers clear on edit or draft redaction while preserving typed lines. */}
        <Vy key={`${typed.join('\n')}-${redactedEpoch}`} meetingId={meetingId} typed={typed} ready={lines > 0 && data.transcriptFits} onJump={onJump} />
      </CardContent>
    </Card>
  );
}

// The click: absent when AI is off (no model, the deployment's switch, no right to work with Vy), so the agenda above is the whole card.
function Vy({ meetingId, typed, ready, onJump }: { meetingId: string; typed: string[]; ready: boolean; onJump: (seconds: number) => void }) {
  const t = useTranslations('meetings.adherence');
  const ask = useTranslations('meetings.ask');
  const f = useFormat();
  const status = useQuery({ ...orpc.meetings.adherence.status.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  const ai = useAiAvailability('meetings');
  const blockedId = useId();
  const check = useMutation({ mutationFn: (): Promise<AdherenceAnswer> => orpc.meetings.adherence.check.call({ meetingId, typed }) });
  if (!status.data) return null;
  const blocked = askBlocked(asAsk(status.data), ai.status);
  if (blocked === 'off' || blocked === 'noModel') return null;
  const cost = status.data.estimate?.cost ?? null;
  const tokens = status.data.estimate ? status.data.estimate.inputTokens + status.data.estimate.outputTokens : null;
  return (
    <div className="space-y-2 border-t border-border pt-3" data-testid="adherence-vy">
      <div className="flex flex-wrap items-center gap-2">
        <AiActionButton size="sm" variant="outline" loading={check.isPending} disabled={!ready || check.isPending} blockedReason={blocked !== null ? ask(`blocked.${blocked}`) : null} blockedReasonId={blockedId} onClick={() => check.mutate()} data-testid="adherence-check">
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
      <div aria-live="polite" className="space-y-2">
        {check.isPending && <p className="text-xs">{t('running')}</p>}
        {check.error && <ErrorText>{errorMessage(check.error)}</ErrorText>}
        {check.data && <AdherenceResult key={check.submittedAt} answer={check.data} onJump={onJump} />}
      </div>
    </div>
  );
}

// The answer from the server's answer alone: each agenda line as it was given with "covered" and the transcript lines it cites, or "not heard"; or "nothing to check", or the fixed words of a failure.
export function AdherenceResult({ answer, onJump }: { answer: AdherenceAnswer; onJump: (seconds: number) => void }) {
  const t = useTranslations('meetings.adherence');
  const [filter, setFilter] = useState<AdherenceFilter>('all');
  const copyKindRef = useRef<'report' | 'uncovered'>('report');
  const [settledCopyKind, setSettledCopyKind] = useState<'report' | 'uncovered'>('report');
  const copyWithKind = useCallback(async (text: string) => {
    const kind = copyKindRef.current;
    const ok = await copyAnalysisText(text);
    if (copyKindRef.current === kind) setSettledCopyKind(kind);
    return ok;
  }, []);
  const copy = useCopyFeedback(copyWithKind);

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

    const handleCopyReport = () => {
      copyKindRef.current = 'report';
      const plainText = formatAdherenceReportPlainText(visibleItems, clock, {
        title: t('title'),
        summary: summaryLine,
        covered: t('covered'),
        notHeard: t('notHeard'),
      });
      copy.run(plainText);
    };

    const handleCopyUncovered = () => {
      copyKindRef.current = 'uncovered';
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
                    onClick={() => setFilter(kind)}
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
                          onClick={() => onJump(cite.startSeconds)}
                        >
                          <span className="font-mono text-xs text-muted-foreground">{clock(cite.startSeconds)}</span>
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
