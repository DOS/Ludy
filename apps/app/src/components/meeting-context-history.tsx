// SPDX-License-Identifier: AGPL-3.0-only
// Continuity across earlier readable meetings linked to the same project, customer (party) or deal (#8698):
// surfaces published decisions and still-open action items from up to 5 earlier meetings the caller may read,
// with live task status, `taskHidden` protection, optional scope filter pills and (for the recorder) a 1-click
// "Add to my notes" button. Renders nothing when there are no earlier readable meetings with decisions or open items.
// Deterministic: no AI calls.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  CONTEXT_HISTORY_DECISIONS_MAX,
  CONTEXT_HISTORY_MEETINGS_MAX,
  SERIES_ITEMS_MAX,
  vnDateOf,
  type MeetingContextHistoryMeeting,
  type MeetingContextHistoryScope,
  type SeriesOpenItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { appendNoteLine, noteLineFor } from '../lib/series-notes.ts';
import { formatContextHistory } from '../lib/meeting-series-workbench.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useMe } from './conversation-inbox.tsx';
import { memberLabel } from './meeting-results.tsx';
import { ErrorText } from './ui.tsx';

// Sensitive read that writes an audit row: avoid refetching on window focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

export function scopeFilterKey(scope: Pick<MeetingContextHistoryScope, 'kind' | 'targetId'>): string {
  return `${scope.kind}:${scope.targetId}`;
}

export function filterContextHistoryMeetings(
  meetings: readonly MeetingContextHistoryMeeting[],
  activeScopeKey: string | null,
): MeetingContextHistoryMeeting[] {
  if (activeScopeKey === null) return [...meetings];
  return meetings.filter((m) => m.matchedScopes.some((s) => scopeFilterKey(s) === activeScopeKey));
}

export function activeContextScopes(
  scopes: readonly MeetingContextHistoryScope[],
  meetings: readonly MeetingContextHistoryMeeting[],
): MeetingContextHistoryScope[] {
  const present = new Set<string>();
  for (const m of meetings) {
    for (const s of m.matchedScopes) present.add(scopeFilterKey(s));
  }
  return scopes.filter((s) => present.has(scopeFilterKey(s)));
}

export function summarizeContextHistoryMeetings(
  meetings: readonly MeetingContextHistoryMeeting[],
): { meetings: number; decisions: number; openItems: number } {
  let decisions = 0;
  let openItems = 0;
  for (const m of meetings) {
    decisions += m.decisions.length;
    for (const item of m.openItems) {
      if (item.taskHidden !== true) openItems += 1;
    }
  }
  return { meetings: meetings.length, decisions, openItems };
}

export function formatScopeChipLabel(scope: Pick<MeetingContextHistoryScope, 'kind' | 'label'>, kindLabel: string): string {
  const trimmed = scope.label?.trim() ?? '';
  return trimmed !== '' ? `${kindLabel}: ${trimmed}` : kindLabel;
}

export function MeetingContextHistory({
  slug,
  meetingId,
  isRecorder,
}: {
  slug: string;
  meetingId: string;
  isRecorder: boolean;
}) {
  const t = useTranslations('meetings.contextHistory');
  const ts = useTranslations('meetings.series');
  const history = useQuery({
    ...orpc.meetings.series.contextHistory.queryOptions({ input: { meetingId } }),
    ...READ_ONCE,
  });
  const { members } = useMe();
  const [selectedScope, setSelectedScope] = useState<string | null>(null);
  const copy = useCopyFeedback();

  const data = history.data;
  if (!data || data.meetings.length === 0) return null;

  const filterableScopes = activeContextScopes(data.scopes, data.meetings);
  const effectiveScope = selectedScope !== null && filterableScopes.some((s) => scopeFilterKey(s) === selectedScope)
    ? selectedScope
    : null;
  const visibleMeetings = filterContextHistoryMeetings(data.meetings, effectiveScope);
  const counts = summarizeContextHistoryMeetings(visibleMeetings);
  const whoOf = (item: SeriesOpenItem) => (item.whoUserId ? memberLabel(members, item.whoUserId, item.who) : (item.assigneeSeat ?? item.who));
  // The copy is what the card shows under the current filter (#9743): no item whose task the caller cannot read, no raw id, no extra read.
  const copyContext = () => copy.run(formatContextHistory(visibleMeetings, whoOf, { decisions: t('decisionsHeading'), openItems: t('openItemsHeading') }));

  return (
    <Card data-testid="meeting-context-history">
      <CardHeader className="space-y-2">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <CardTitle role="heading" aria-level={2} className="text-base font-medium">
              {t('title')}
            </CardTitle>
            <CardDescription className="text-xs text-muted-foreground" data-testid="context-history-summary">
              {t('summary', {
                meetings: t('meetingsCount', { count: counts.meetings }),
                decisions: t('decisionsCount', { count: counts.decisions }),
                openItems: t('openItemsCount', { count: counts.openItems }),
              })}
            </CardDescription>
          </div>
          <Link
            to="/$slug/meetings"
            params={{ slug }}
            search={{ meetingsTab: 'decisions' }}
            className={`text-xs font-medium text-primary underline-offset-4 hover:underline ${PHONE_TARGET}`}
            data-testid="context-history-decisions-register"
          >
            {t('decisionsRegisterLink')}
          </Link>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" className="max-md:min-h-11" onClick={copyContext} data-testid="context-history-copy">
            {t('copyContext')}
          </Button>
          <span role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="context-history-copy-status">
            {copy.state === 'copied' ? t('copied') : copy.state === 'failed' ? t('copyFailed') : null}
          </span>
        </div>
        {filterableScopes.length > 1 && (
          <div
            role="group"
            aria-label={t('filterLabel')}
            className="flex flex-wrap gap-1.5"
            data-testid="context-history-filters"
          >
            <Button
              type="button"
              size="sm"
              variant={effectiveScope === null ? 'default' : 'outline'}
              aria-pressed={effectiveScope === null}
              onClick={() => setSelectedScope(null)}
            >
              {t('filterAll')}
            </Button>
            {filterableScopes.map((scope) => {
              const key = scopeFilterKey(scope);
              const pressed = effectiveScope === key;
              return (
                <Button
                  key={key}
                  type="button"
                  size="sm"
                  variant={pressed ? 'default' : 'outline'}
                  aria-pressed={pressed}
                  onClick={() => setSelectedScope(pressed ? null : key)}
                  data-testid="context-history-filter"
                >
                  {formatScopeChipLabel(scope, t(`scopeKind.${scope.kind}`))}
                </Button>
              );
            })}
          </div>
        )}
      </CardHeader>
      <CardContent className="space-y-4">
        <ol className="space-y-4" data-testid="context-history-list">
          {visibleMeetings.map((entry) => (
            <li
              key={entry.meetingId}
              className="space-y-2 rounded-md border border-border p-3"
              data-testid="context-history-meeting"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Link
                    to="/$slug/meetings/$id"
                    params={{ slug, id: entry.meetingId }}
                    className={`text-sm font-medium text-primary underline-offset-4 hover:underline ${PHONE_TARGET}`}
                    data-testid="context-history-meeting-link"
                  >
                    {entry.title}
                  </Link>
                  <span className="text-xs text-muted-foreground">{vnDateOf(entry.startedAt)}</span>
                </div>
                <div className="flex flex-wrap gap-1">
                  {entry.matchedScopes.map((scope) => (
                    <Badge key={scopeFilterKey(scope)} variant="outline" className="text-xs">
                      {formatScopeChipLabel(scope, t(`scopeKind.${scope.kind}`))}
                    </Badge>
                  ))}
                </div>
              </div>

              {entry.decisions.length > 0 && (
                <div className="space-y-1" data-testid="context-history-decisions">
                  <p className="text-xs font-medium text-muted-foreground">{t('decisionsHeading')}</p>
                  <ul className="list-disc space-y-1 pl-5 text-sm">
                    {entry.decisions.map((decision, idx) => (
                      <li key={`${entry.meetingId}-dec-${idx}`} data-testid="context-history-decision">
                        {decision}
                      </li>
                    ))}
                  </ul>
                  {entry.decisionsCut === true && (
                    <p className="text-xs text-muted-foreground" data-testid="context-history-decisions-cut">
                      {t('decisionsCut', { count: String(CONTEXT_HISTORY_DECISIONS_MAX) })}
                    </p>
                  )}
                </div>
              )}

              {entry.openItems.length > 0 && (
                <div className="space-y-1.5" data-testid="context-history-open-items">
                  <p className="text-xs font-medium text-muted-foreground">{t('openItemsHeading')}</p>
                  <ul className="space-y-2">
                    {entry.openItems.map((item) => (
                      <HistoryOpenItem
                        key={item.id}
                        item={item}
                        meetingId={meetingId}
                        isRecorder={isRecorder}
                        who={
                          item.whoUserId
                            ? memberLabel(members, item.whoUserId, item.who)
                            : (item.assigneeSeat ?? item.who)
                        }
                      />
                    ))}
                  </ul>
                  {entry.openItemsCut === true && (
                    <p className="text-xs text-muted-foreground" data-testid="context-history-open-items-cut">
                      {ts('cut', { count: String(SERIES_ITEMS_MAX) })}
                    </p>
                  )}
                </div>
              )}
            </li>
          ))}
        </ol>
        {data.hasMore && (
          <p className="text-xs text-muted-foreground" data-testid="context-history-more">
            {t('moreAvailable', { count: String(CONTEXT_HISTORY_MEETINGS_MAX) })}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

function HistoryOpenItem({
  item,
  meetingId,
  isRecorder,
  who,
}: {
  item: SeriesOpenItem;
  meetingId: string;
  isRecorder: boolean;
  who: string;
}) {
  const ts = useTranslations('meetings.series');
  const [full, setFull] = useState(false);
  const carry = useMutation({
    mutationFn: async () => {
      const notes = await orpc.meetings.results.notesGet.call({ meetingId });
      const next = appendNoteLine(notes.body, noteLineFor(item.title, who));
      if (next === null) {
        setFull(true);
        return null;
      }
      setFull(false);
      return orpc.meetings.results.notesSave.call({ meetingId, body: next, basedOn: notes.updatedAt });
    },
    onSuccess: (done) => {
      if (!done) return;
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.notesGet.key() });
      requestAnimationFrame(() => document.getElementById(`context-carried-${item.id}`)?.focus());
    },
  });

  return (
    <li className="flex flex-wrap items-center gap-2 text-sm" data-testid="context-history-item" data-assigned={item.assigned}>
      <span id={`context-item-${item.id}`} className="font-medium">
        {item.title}
      </span>
      {who !== '' && <span className="text-muted-foreground">{who}</span>}
      {item.taskHidden === true ? (
        <span className="text-xs text-muted-foreground" data-testid="context-history-task-hidden">
          {ts('taskHidden')}
        </span>
      ) : item.assigned ? (
        item.taskStatus && <Badge variant="outline">{ts(`status.${item.taskStatus}`)}</Badge>
      ) : (
        <Badge variant="secondary">{ts('unassigned')}</Badge>
      )}
      {item.due && <span className="text-xs text-muted-foreground">{ts('due', { date: vnDateOf(item.due) })}</span>}
      {isRecorder && (
        <>
          {!(carry.isSuccess && carry.data) && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-describedby={`context-item-${item.id}`}
              loading={carry.isPending}
              onClick={() => carry.mutate()}
            >
              {ts('carry')}
            </Button>
          )}
          <span id={`context-carried-${item.id}`} tabIndex={-1} role="status" className="text-xs text-muted-foreground">
            {carry.isSuccess && carry.data ? ts('carried') : null}
          </span>
        </>
      )}
      {full && <ErrorText>{ts('notesFull')}</ErrorText>}
      {carry.error && <ErrorText>{errorMessage(carry.error)}</ErrorText>}
    </li>
  );
}
