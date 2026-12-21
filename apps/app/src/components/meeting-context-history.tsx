// SPDX-License-Identifier: AGPL-3.0-only
// Continuity across earlier readable meetings linked to the same project, customer (party) or deal (#8698):
// surfaces published decisions and still-open action items from up to 5 earlier meetings the caller may read,
// with live task status, `taskHidden` protection, optional scope filter pills and (for the recorder) a 1-click
// "Add to my notes" button. Renders nothing when there are no earlier readable meetings with decisions or open items.
// Deterministic: no AI calls.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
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
import { formatContextHistory, scrubIds, seriesChecklistLines } from '../lib/meeting-series-workbench.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useMe } from './conversation-inbox.tsx';
import { memberLabel } from './meeting-results.tsx';
import { ErrorText } from './ui.tsx';

// Sensitive read that writes an audit row: avoid refetching on window focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

const INLINE_BREAK_PATTERN = /[\t\n\r\v\f\u0085\u2028\u2029]/g;
const UNSAFE_UNICODE_PATTERN = /[\p{Cc}\p{Cf}\p{Cs}\u034F\u180B-\u180E\u{E0000}-\u{E007F}]/gu;

/** Normalizes Vietnamese text to NFC and strips control, format/bidi, line-separator, and lone-surrogate code points. */
export function sanitizeContextText(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  return value
    .replace(INLINE_BREAK_PATTERN, ' ')
    .replace(UNSAFE_UNICODE_PATTERN, '')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Formats an ISO instant as a Vietnam calendar day (YYYY-MM-DD), returning null on malformed or unparseable input. */
export function formatContextDate(iso: string | null | undefined): string | null {
  if (typeof iso !== 'string') return null;
  const trimmed = iso.trim();
  if (trimmed === '') return null;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return null;
  try {
    const formatted = vnDateOf(trimmed);
    if (!formatted || formatted.includes('NaN') || /invalid/i.test(formatted)) return null;
    return formatted;
  } catch {
    return null;
  }
}

function normalizeScopeKey(key: string): string {
  const sep = key.indexOf(':');
  if (sep === -1) return key.trim().toLowerCase();
  return `${key.slice(0, sep).trim().toLowerCase()}:${key.slice(sep + 1).trim().toLowerCase()}`;
}

export function scopeFilterKey(scope: Pick<MeetingContextHistoryScope, 'kind' | 'targetId'>): string {
  const kind = typeof scope.kind === 'string' ? scope.kind.trim().toLowerCase() : '';
  const targetId = typeof scope.targetId === 'string' ? scope.targetId.trim().toLowerCase() : '';
  return `${kind}:${targetId}`;
}

export function filterContextHistoryMeetings(
  meetings: readonly MeetingContextHistoryMeeting[] | null | undefined,
  activeScopeKey: string | null,
): MeetingContextHistoryMeeting[] {
  if (!Array.isArray(meetings)) return [];
  const valid = meetings.filter((m): m is MeetingContextHistoryMeeting => Boolean(m && typeof m === 'object'));
  if (activeScopeKey === null) return valid;
  const targetKey = normalizeScopeKey(activeScopeKey);
  return valid.filter(
    (m) =>
      Array.isArray(m.matchedScopes) &&
      m.matchedScopes.some((s) => Boolean(s && typeof s === 'object') && scopeFilterKey(s) === targetKey),
  );
}

export function activeContextScopes(
  scopes: readonly MeetingContextHistoryScope[] | null | undefined,
  meetings: readonly MeetingContextHistoryMeeting[] | null | undefined,
): MeetingContextHistoryScope[] {
  if (!Array.isArray(scopes) || !Array.isArray(meetings)) return [];
  const present = new Set<string>();
  for (const m of meetings) {
    if (!m || typeof m !== 'object' || !Array.isArray(m.matchedScopes)) continue;
    for (const s of m.matchedScopes) {
      if (s && typeof s === 'object') present.add(scopeFilterKey(s));
    }
  }
  const seen = new Set<string>();
  const out: MeetingContextHistoryScope[] = [];
  for (const s of scopes) {
    if (!s || typeof s !== 'object') continue;
    const key = scopeFilterKey(s);
    if (!present.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

export function summarizeContextHistoryMeetings(
  meetings: readonly MeetingContextHistoryMeeting[] | null | undefined,
): { meetings: number; decisions: number; openItems: number } {
  if (!Array.isArray(meetings)) return { meetings: 0, decisions: 0, openItems: 0 };
  let meetingCount = 0;
  let decisions = 0;
  let openItems = 0;
  for (const m of meetings) {
    if (!m || typeof m !== 'object') continue;
    meetingCount += 1;
    if (Array.isArray(m.decisions)) {
      for (const decision of m.decisions) {
        if (typeof decision === 'string') decisions += 1;
      }
    }
    if (Array.isArray(m.openItems)) {
      for (const item of m.openItems) {
        if (item && typeof item === 'object' && item.taskHidden !== true) openItems += 1;
      }
    }
  }
  return { meetings: meetingCount, decisions, openItems };
}

export function formatScopeChipLabel(scope: Pick<MeetingContextHistoryScope, 'kind' | 'label'>, kindLabel: string): string {
  const safeKind = sanitizeContextText(kindLabel);
  const safeLabel = sanitizeContextText(scope.label);
  if (safeKind === '') return safeLabel;
  return safeLabel !== '' ? `${safeKind}: ${safeLabel}` : safeKind;
}

function deduplicateScopes(scopes: readonly MeetingContextHistoryScope[] | null | undefined): MeetingContextHistoryScope[] {
  if (!Array.isArray(scopes)) return [];
  const seen = new Set<string>();
  const out: MeetingContextHistoryScope[] = [];
  for (const scope of scopes) {
    if (!scope || typeof scope !== 'object') continue;
    const key = scopeFilterKey(scope);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(scope);
  }
  return out;
}

function buildContextCopyText(
  meetings: readonly MeetingContextHistoryMeeting[],
  whoOf: (item: SeriesOpenItem) => string,
  labels: { decisions: string; openItems: string },
): string {
  const sanitizedMeetings: MeetingContextHistoryMeeting[] = [];
  let hasInvalidDate = false;
  for (const m of meetings) {
    if (!m || typeof m !== 'object') continue;
    const sanitized: MeetingContextHistoryMeeting = {
      ...m,
      title: sanitizeContextText(m.title),
      decisions: Array.isArray(m.decisions)
        ? m.decisions.filter((d): d is string => typeof d === 'string').map(sanitizeContextText)
        : [],
      openItems: Array.isArray(m.openItems)
        ? m.openItems
            .filter((item): item is SeriesOpenItem => Boolean(item && typeof item === 'object'))
            .map((item) => ({
              ...item,
              title: sanitizeContextText(item.title),
              who: sanitizeContextText(item.who),
            }))
        : [],
    };
    if (formatContextDate(m.startedAt) === null) {
      hasInvalidDate = true;
    }
    sanitizedMeetings.push(sanitized);
  }
  if (sanitizedMeetings.length === 0) return '';
  const safeWhoOf = (item: SeriesOpenItem) => sanitizeContextText(whoOf(item));
  if (!hasInvalidDate) {
    try {
      return formatContextHistory(sanitizedMeetings, safeWhoOf, labels).trim();
    } catch {
      return '';
    }
  }
  const blocks: string[] = [];
  for (const m of sanitizedMeetings) {
    if (formatContextDate(m.startedAt) !== null) {
      try {
        const formatted = formatContextHistory([m], safeWhoOf, labels).trim();
        if (formatted !== '') blocks.push(formatted);
      } catch {
        // Skip unformattable entry.
      }
      continue;
    }
    const heading = scrubIds(m.title);
    const lines: string[] = heading !== '' ? [heading] : [];
    const decisions = m.decisions.map(scrubIds).filter((d) => d !== '');
    if (decisions.length > 0) {
      lines.push(`${labels.decisions}:`);
      for (const decision of decisions) lines.push(`- ${decision}`);
    }
    const items = seriesChecklistLines(m.openItems, safeWhoOf);
    if (items.length > 0) {
      lines.push(`${labels.openItems}:`);
      lines.push(...items);
    }
    if (lines.length > 0) blocks.push(lines.join('\n'));
  }
  return blocks.join('\n\n').trim();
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
  const contextKey = `${slug}\0${meetingId}`;
  const [scopeState, setScopeState] = useState<{ key: string; scope: string | null }>({
    key: contextKey,
    scope: null,
  });
  const selectedScope = scopeState.key === contextKey ? scopeState.scope : null;
  const setSelectedScope = (next: string | null) => setScopeState({ key: contextKey, scope: next });
  const copy = useCopyFeedback();
  const resetCopy = copy.reset;

  const data = history.data;
  const meetings = Array.isArray(data?.meetings) ? data.meetings : [];
  const scopes = Array.isArray(data?.scopes) ? data.scopes : [];
  const filterableScopes = activeContextScopes(scopes, meetings);
  const effectiveScope =
    selectedScope !== null && filterableScopes.some((s) => scopeFilterKey(s) === selectedScope)
      ? selectedScope
      : null;

  useEffect(() => {
    setScopeState((prev) => (prev.key === contextKey && prev.scope === null ? prev : { key: contextKey, scope: null }));
    resetCopy();
  }, [contextKey, resetCopy]);

  useEffect(() => {
    resetCopy();
  }, [effectiveScope, resetCopy]);

  if (!data || meetings.length === 0) return null;

  const visibleMeetings = filterContextHistoryMeetings(meetings, effectiveScope);
  const counts = summarizeContextHistoryMeetings(visibleMeetings);
  const whoOf = (item: SeriesOpenItem) =>
    sanitizeContextText(item.whoUserId ? memberLabel(members, item.whoUserId, item.who) : (item.assigneeSeat ?? item.who));
  // The copy is what the card shows under the current filter (#9743): no item whose task the caller cannot read, no raw id, no extra read.
  const formattedCopyText = buildContextCopyText(visibleMeetings, whoOf, {
    decisions: t('decisionsHeading'),
    openItems: t('openItemsHeading'),
  });
  const canCopy = formattedCopyText !== '';
  const copyContext = () => {
    if (!canCopy) return;
    copy.run(formattedCopyText);
  };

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
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            disabled={!canCopy}
            onClick={copyContext}
            data-testid="context-history-copy"
          >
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
              className="max-md:min-h-11"
              aria-pressed={effectiveScope === null}
              onClick={() => setSelectedScope(null)}
              data-testid="context-history-filter-all"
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
                  className="max-md:min-h-11"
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
          {visibleMeetings.map((entry) => {
            const startedDate = formatContextDate(entry.startedAt);
            const matchedScopes = deduplicateScopes(entry.matchedScopes);
            const decisions = Array.isArray(entry.decisions)
              ? entry.decisions
                  .filter((d): d is string => typeof d === 'string')
                  .map(sanitizeContextText)
                  .filter((d) => d !== '')
              : [];
            const openItems = Array.isArray(entry.openItems)
              ? entry.openItems.filter((item): item is SeriesOpenItem => Boolean(item && typeof item === 'object'))
              : [];
            return (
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
                      {sanitizeContextText(entry.title)}
                    </Link>
                    {startedDate !== null && <span className="text-xs text-muted-foreground">{startedDate}</span>}
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {matchedScopes.map((scope) => (
                      <Badge key={scopeFilterKey(scope)} variant="outline" className="text-xs">
                        {formatScopeChipLabel(scope, t(`scopeKind.${scope.kind}`))}
                      </Badge>
                    ))}
                  </div>
                </div>

                {decisions.length > 0 && (
                  <div className="space-y-1" data-testid="context-history-decisions">
                    <p className="text-xs font-medium text-muted-foreground">{t('decisionsHeading')}</p>
                    <ul className="list-disc space-y-1 pl-5 text-sm">
                      {decisions.map((decision, idx) => (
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

                {openItems.length > 0 && (
                  <div className="space-y-1.5" data-testid="context-history-open-items">
                    <p className="text-xs font-medium text-muted-foreground">{t('openItemsHeading')}</p>
                    <ul className="space-y-2">
                      {openItems.map((item) => (
                        <HistoryOpenItem
                          key={item.id}
                          item={item}
                          meetingId={meetingId}
                          isRecorder={isRecorder}
                          who={whoOf(item)}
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
            );
          })}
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

interface CarryVars {
  meetingId: string;
  itemId: string;
  title: string;
  who: string;
  epoch: number;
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
  const instanceId = useId();
  const itemTitleId = `context-item-${instanceId}`;
  const carriedStatusId = `context-carried-${instanceId}`;
  const carriedBadgeRef = useRef<HTMLSpanElement | null>(null);
  const mountedRef = useRef(true);
  const epochRef = useRef(0);
  const carryingRef = useRef(false);
  const rafIdRef = useRef<number | null>(null);
  const prevTargetRef = useRef<{ meetingId: string; itemId: string }>({ meetingId, itemId: item.id });
  const [fullTarget, setFullTarget] = useState<{ meetingId: string; itemId: string } | null>(null);

  const safeTitle = sanitizeContextText(item.title);
  const safeWho = sanitizeContextText(who);
  const dueDate = formatContextDate(item.due);

  const carry = useMutation({
    mutationFn: async (vars: CarryVars) => {
      const isCurrent = () => mountedRef.current && epochRef.current === vars.epoch;
      const notes = await orpc.meetings.results.notesGet.call({ meetingId: vars.meetingId });
      if (!isCurrent()) return null;
      const next = appendNoteLine(notes.body, noteLineFor(vars.title, vars.who));
      if (next === null) {
        if (isCurrent()) setFullTarget({ meetingId: vars.meetingId, itemId: vars.itemId });
        return null;
      }
      if (isCurrent()) setFullTarget(null);
      return orpc.meetings.results.notesSave.call({ meetingId: vars.meetingId, body: next, basedOn: notes.updatedAt });
    },
    onSuccess: (done, vars) => {
      if (!done) return;
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.notesGet.key() });
      if (!mountedRef.current || epochRef.current !== vars.epoch) return;
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      rafIdRef.current = requestAnimationFrame(() => {
        rafIdRef.current = null;
        if (!mountedRef.current || epochRef.current !== vars.epoch) return;
        carriedBadgeRef.current?.focus();
      });
    },
    onSettled: (_data, _error, vars) => {
      if (epochRef.current === vars.epoch) {
        carryingRef.current = false;
      }
    },
  });

  const resetCarry = carry.reset;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      carryingRef.current = false;
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const prev = prevTargetRef.current;
    if (prev.meetingId === meetingId && prev.itemId === item.id) return;
    prevTargetRef.current = { meetingId, itemId: item.id };
    epochRef.current += 1;
    carryingRef.current = false;
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    setFullTarget(null);
    resetCarry();
  }, [meetingId, item.id, resetCarry]);

  const matchesTarget = carry.variables?.meetingId === meetingId && carry.variables?.itemId === item.id;
  const isPending = carry.isPending && matchesTarget;
  const isCarried = Boolean(carry.isSuccess && carry.data) && matchesTarget;
  const showCarryError = Boolean(carry.error) && matchesTarget;
  const isFull = fullTarget !== null && fullTarget.meetingId === meetingId && fullTarget.itemId === item.id;

  const handleCarry = () => {
    if (carryingRef.current || isPending || isCarried) return;
    carryingRef.current = true;
    setFullTarget(null);
    carry.mutate({
      meetingId,
      itemId: item.id,
      title: safeTitle,
      who: safeWho,
      epoch: epochRef.current,
    });
  };

  return (
    <li className="flex flex-wrap items-center gap-2 text-sm" data-testid="context-history-item" data-assigned={item.assigned}>
      <span id={itemTitleId} className="font-medium">
        {safeTitle}
      </span>
      {safeWho !== '' && <span className="text-muted-foreground">{safeWho}</span>}
      {item.taskHidden === true ? (
        <span className="text-xs text-muted-foreground" data-testid="context-history-task-hidden">
          {ts('taskHidden')}
        </span>
      ) : item.assigned ? (
        item.taskStatus && <Badge variant="outline">{ts(`status.${item.taskStatus}`)}</Badge>
      ) : (
        <Badge variant="secondary">{ts('unassigned')}</Badge>
      )}
      {dueDate !== null && <span className="text-xs text-muted-foreground">{ts('due', { date: dueDate })}</span>}
      {isRecorder && (
        <>
          {!isCarried && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              aria-describedby={itemTitleId}
              disabled={isPending}
              loading={isPending}
              onClick={handleCarry}
              data-testid="context-history-carry"
            >
              {ts('carry')}
            </Button>
          )}
          <span
            ref={carriedBadgeRef}
            id={carriedStatusId}
            tabIndex={-1}
            role="status"
            aria-live="polite"
            className="text-xs text-muted-foreground"
            data-testid="context-history-carried"
          >
            {isCarried ? ts('carried') : null}
          </span>
        </>
      )}
      {isFull && <ErrorText>{ts('notesFull')}</ErrorText>}
      {showCarryError && carry.error && <ErrorText>{errorMessage(carry.error)}</ErrorText>}
    </li>
  );
}
