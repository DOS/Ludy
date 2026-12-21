// SPDX-License-Identifier: AGPL-3.0-only
// The owner's compliance deletion of meetings (#2703, ADR-0047), on the personal-data screen: every meeting of the org, the attendees-only
// ones the owner cannot read included, as metadata only (date, recorder, visibility, status, retention dates; never a title or any
// text), a page at a time, with a delete per row behind a confirmation. Listing is a command that leaves an audit row per call, so the
// page is asked once (no refetch on focus); a delete refreshes it.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { MeetingOwnerListItem } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, getCurrentOrg, isStepUpRequired, orpc } from '../lib/api.ts';
import {
  OWNER_DELETION_VISIBILITY_FILTERS,
  type OwnerDeletionVisibilityFilter,
  countOwnerDeletionVisibility,
  filterOwnerDeletionItems,
  getOwnerDeletionPageNumber,
  isOwnerDeletionEmptiedLaterPage,
  popOwnerDeletionPage,
} from '../lib/meeting-governance-handoffs-workbench.ts';
import { toast } from '../lib/toast.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { StepUpPrompt } from './two-factor.tsx';
import { DataTable, Empty, ErrorText, TableSkeleton } from './ui.tsx';

type Cursor = { afterStartedAt: string; afterId: string };
type DeleteTarget = { meetingId: string; epoch: number; orgSlug: string | null };
type DeleteMutationVars = { meetingId: string; epoch: number; orgSlug: string | null };

const FALLBACK_TEXT = '-';
const ISO_CALENDAR_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:$|[Tt\s])/;
const PG_TIMESTAMP_SPACE_RE = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(.*)$/;
const SHORT_TZ_OFFSET_RE = /([+-]\d{2})$/;
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

function normalizeDateTimeForParse(value: string): string {
  const spaceMatch = PG_TIMESTAMP_SPACE_RE.exec(value);
  const withT = spaceMatch ? `${spaceMatch[1]}T${spaceMatch[2]}${spaceMatch[3] ?? ''}` : value;
  return withT.replace(SHORT_TZ_OFFSET_RE, '$1:00');
}

function readCurrentOrgSafe(): string | null {
  try {
    return typeof getCurrentOrg === 'function' ? getCurrentOrg() : null;
  } catch {
    return null;
  }
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    Number.isFinite(utc.getTime()) &&
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  );
}

function hasValidIsoDatePrefixIfPresent(value: string): boolean {
  const match = ISO_DATE_PREFIX_RE.exec(value);
  if (!match) return true;
  const [, y, m, d] = match;
  return isValidCalendarDate(Number(y), Number(m), Number(d));
}

export function safeFormatOwnerDate(
  value: string | null | undefined,
  formatter: (input: string | null | undefined) => string,
): string {
  if (typeof value !== 'string') return FALLBACK_TEXT;
  const trimmed = value.trim();
  if (trimmed === '') return FALLBACK_TEXT;
  const exact = ISO_CALENDAR_DATE_RE.exec(trimmed);
  let inputForFormatter = trimmed;
  if (exact) {
    const [, y, m, d] = exact;
    if (!isValidCalendarDate(Number(y), Number(m), Number(d))) return FALLBACK_TEXT;
  } else {
    const prefix = ISO_DATE_PREFIX_RE.exec(trimmed);
    if (!prefix) return FALLBACK_TEXT;
    const [, y, m, d] = prefix;
    if (!isValidCalendarDate(Number(y), Number(m), Number(d))) return FALLBACK_TEXT;
    inputForFormatter = normalizeDateTimeForParse(trimmed);
    if (!Number.isFinite(Date.parse(inputForFormatter))) return FALLBACK_TEXT;
  }
  try {
    const formatted = formatter(inputForFormatter);
    if (typeof formatted !== 'string' || formatted.trim() === '' || formatted === 'Invalid Date') {
      return FALLBACK_TEXT;
    }
    return formatted;
  } catch {
    return FALLBACK_TEXT;
  }
}

export function safeFormatOwnerDateTime(
  value: string | null | undefined,
  formatter: (input: string | null | undefined) => string,
): string {
  if (typeof value !== 'string') return FALLBACK_TEXT;
  const trimmed = value.trim();
  if (trimmed === '') return FALLBACK_TEXT;
  if (!hasValidIsoDatePrefixIfPresent(trimmed)) return FALLBACK_TEXT;
  const normalized = normalizeDateTimeForParse(trimmed);
  if (!Number.isFinite(Date.parse(normalized))) return FALLBACK_TEXT;
  try {
    const formatted = formatter(normalized);
    if (typeof formatted !== 'string' || formatted.trim() === '' || formatted === 'Invalid Date') {
      return FALLBACK_TEXT;
    }
    return formatted;
  } catch {
    return FALLBACK_TEXT;
  }
}

function sanitizeDisplayText(raw: string): string {
  if (raw === '') return '';
  let out = '';
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      ch === '\t' ||
      ch === '\n' ||
      ch === '\r' ||
      code === 0x000b ||
      code === 0x000c ||
      code === 0x0085 ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      out += ' ';
      continue;
    }
    const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    const isLoneSurrogate = code >= 0xd800 && code <= 0xdfff;
    const isBidi =
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    const isZeroWidthOrFormat =
      code === 0x00ad ||
      code === 0x034f ||
      code === 0x115f ||
      code === 0x1160 ||
      (code >= 0x180b && code <= 0x180e) ||
      (code >= 0x200b && code <= 0x200d) ||
      (code >= 0x2060 && code <= 0x2065) ||
      (code >= 0x206a && code <= 0x206f) ||
      code === 0x2800 ||
      code === 0x3164 ||
      (code >= 0xfe00 && code <= 0xfe0f) ||
      code === 0xfeff ||
      code === 0xffa0 ||
      (code >= 0xfff9 && code <= 0xfffb) ||
      (code >= 0x1d173 && code <= 0x1d17a) ||
      (code >= 0xe0100 && code <= 0xe01ef);
    const isUnicodeTag = code >= 0xe0000 && code <= 0xe007f;
    if (!isControl && !isLoneSurrogate && !isBidi && !isZeroWidthOrFormat && !isUnicodeTag) {
      out += ch;
    }
  }
  return out.replace(/\p{Cf}/gu, '').normalize('NFC').replace(/\s+/gu, ' ').trim();
}

export function sanitizeOwnerRecorderName(
  nameOf: (userId: string) => string,
  userId: string,
): string {
  let raw: unknown;
  try {
    raw = nameOf(userId);
  } catch {
    return FALLBACK_TEXT;
  }
  if (typeof raw !== 'string') return FALLBACK_TEXT;
  const cleaned = sanitizeDisplayText(raw);
  return cleaned === '' ? FALLBACK_TEXT : cleaned;
}

export function MeetingOwnerDeletion({
  nameOf,
  orgSlug,
}: {
  nameOf: (userId: string) => string;
  orgSlug?: string | null | undefined;
}) {
  const queryClient = useQueryClient();
  const t = useTranslations('personalData.meetingDeletion');
  const f = useFormat();
  const headingId = useId();
  const hasExplicitOrgSlug = orgSlug !== undefined;
  const resolvedOrgSlug = hasExplicitOrgSlug ? orgSlug : readCurrentOrgSafe();

  // The cursors of the pages opened after the first: the last one is the page shown.
  const [prevOrgSlug, setPrevOrgSlug] = useState<string | null>(resolvedOrgSlug);
  const [pages, setPages] = useState<Cursor[]>([]);
  const [confirming, setConfirming] = useState<MeetingOwnerListItem | null>(null);
  // The meeting a delete was asked for, kept for the repeat after a fresh second factor.
  const [deleting, setDeleting] = useState<DeleteTarget | null>(null);
  const [visibilityFilter, setVisibilityFilter] = useState<OwnerDeletionVisibilityFilter>('all');
  const [deletePending, setDeletePending] = useState(false);

  // Reset org-scoped state synchronously on org switch so cursors, filters, confirming modal, and Step-Up never bleed across orgs.
  const orgChanged = resolvedOrgSlug !== prevOrgSlug;
  if (orgChanged) {
    setPrevOrgSlug(resolvedOrgSlug);
    setPages([]);
    setConfirming(null);
    setDeleting(null);
    setVisibilityFilter('all');
    setDeletePending(false);
  }
  const activePages = orgChanged ? [] : pages;
  const activeConfirming = orgChanged ? null : confirming;
  const activeDeleting = orgChanged ? null : deleting;
  const activeVisibilityFilter = orgChanged ? 'all' : visibilityFilter;
  const activeDeletePending = orgChanged ? false : deletePending;

  const mountedRef = useRef(true);
  const deleteEpochRef = useRef(0);
  const deleteInFlightRef = useRef(false);
  const activeOrgRef = useRef<string | null>(resolvedOrgSlug);
  const hasExplicitOrgPropRef = useRef(hasExplicitOrgSlug);
  const prevOrgEffectRef = useRef<string | null>(resolvedOrgSlug);

  const getLiveOrgScope = () =>
    hasExplicitOrgPropRef.current ? activeOrgRef.current : readCurrentOrgSafe();

  const cursor = activePages[activePages.length - 1];
  const listOptions = orpc.meetings.ownerList.queryOptions({ input: cursor ?? {} });
  const list = useQuery({
    ...listOptions,
    queryKey: [...listOptions.queryKey, { orgSlug: resolvedOrgSlug }],
    enabled: !orgChanged,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });

  const remove = useMutation({
    mutationFn: async ({ meetingId }: DeleteMutationVars) =>
      orpc.meetings.ownerDelete.call({ meetingId }),
    onSuccess: (_res, vars) => {
      if (
        !mountedRef.current ||
        deleteEpochRef.current !== vars.epoch ||
        getLiveOrgScope() !== vars.orgSlug
      ) {
        return;
      }
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.ownerList.key() });
      setDeleting(null);
      toast(t('deleted'), 'success');
    },
    onError: (err, vars) => {
      if (
        !mountedRef.current ||
        deleteEpochRef.current !== vars.epoch ||
        getLiveOrgScope() !== vars.orgSlug
      ) {
        return;
      }
      // A fresh second factor is asked for below, and the same delete is repeated once it is verified.
      if (!isStepUpRequired(err)) {
        setDeleting(null);
        toast(errorMessage(err), 'error');
      }
    },
    onSettled: (_res, _err, vars) => {
      if (vars.epoch === deleteEpochRef.current) {
        deleteInFlightRef.current = false;
        if (mountedRef.current) {
          setDeletePending(false);
        }
      }
    },
  });

  const resetRemoveRef = useRef(remove.reset);
  useEffect(() => {
    resetRemoveRef.current = remove.reset;
  }, [remove.reset]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      deleteEpochRef.current += 1;
      deleteInFlightRef.current = false;
    };
  }, []);

  useIsomorphicLayoutEffect(() => {
    activeOrgRef.current = resolvedOrgSlug;
    hasExplicitOrgPropRef.current = hasExplicitOrgSlug;
  }, [resolvedOrgSlug, hasExplicitOrgSlug]);

  useIsomorphicLayoutEffect(() => {
    if (prevOrgEffectRef.current === resolvedOrgSlug) return;
    prevOrgEffectRef.current = resolvedOrgSlug;
    deleteEpochRef.current += 1;
    deleteInFlightRef.current = false;
    setPages((curr) => (curr.length === 0 ? curr : []));
    setConfirming(null);
    setDeleting(null);
    setVisibilityFilter('all');
    setDeletePending(false);
    resetRemoveRef.current();
  }, [resolvedOrgSlug]);

  const isCurrentOrgMutationPending =
    remove.isPending &&
    activeDeleting !== null &&
    remove.variables?.epoch === activeDeleting.epoch &&
    remove.variables?.orgSlug === resolvedOrgSlug;
  const isDeletePending = activeDeletePending || isCurrentOrgMutationPending;
  const paginationDisabled = list.isFetching || isDeletePending;

  const goToPages = (nextPages: Cursor[]) => {
    if (paginationDisabled || deleteInFlightRef.current) return;
    deleteEpochRef.current += 1;
    remove.reset();
    setDeleting(null);
    setConfirming(null);
    setVisibilityFilter('all');
    setPages(nextPages);
  };

  const handleConfirmDelete = () => {
    if (!activeConfirming || deleteInFlightRef.current || isDeletePending) return;
    const liveOrg = hasExplicitOrgSlug ? resolvedOrgSlug : readCurrentOrgSafe();
    if (liveOrg !== resolvedOrgSlug) {
      setConfirming(null);
      return;
    }
    const nextEpoch = deleteEpochRef.current + 1;
    deleteEpochRef.current = nextEpoch;
    deleteInFlightRef.current = true;
    setDeletePending(true);
    remove.reset();
    setDeleting({ meetingId: activeConfirming.id, epoch: nextEpoch, orgSlug: liveOrg });
    setConfirming(null);
    remove.mutate({ meetingId: activeConfirming.id, epoch: nextEpoch, orgSlug: liveOrg });
  };

  const handleStepUpVerified = () => {
    if (!activeDeleting || deleteInFlightRef.current || isDeletePending) return;
    if (activeDeleting.epoch !== deleteEpochRef.current) return;
    const liveOrg = hasExplicitOrgSlug ? resolvedOrgSlug : readCurrentOrgSafe();
    if (liveOrg !== activeDeleting.orgSlug || liveOrg !== resolvedOrgSlug) {
      deleteEpochRef.current += 1;
      remove.reset();
      setDeleting(null);
      return;
    }
    const nextEpoch = deleteEpochRef.current + 1;
    deleteEpochRef.current = nextEpoch;
    deleteInFlightRef.current = true;
    setDeletePending(true);
    setDeleting({ meetingId: activeDeleting.meetingId, epoch: nextEpoch, orgSlug: liveOrg });
    remove.mutate({ meetingId: activeDeleting.meetingId, epoch: nextEpoch, orgSlug: liveOrg });
  };

  const safeDate = (value: string | null | undefined) => safeFormatOwnerDate(value, f.date);
  const safeDateTime = (value: string | null | undefined) => safeFormatOwnerDateTime(value, f.dateTime);
  const safeRecorderName = (userId: string) => sanitizeOwnerRecorderName(nameOf, userId);

  const items = list.data?.items ?? [];
  const next = list.data?.next ?? null;
  const pageNumber = getOwnerDeletionPageNumber(activePages);
  const visibilityCounts = countOwnerDeletionVisibility(items);
  const visibleItems = filterOwnerDeletionItems(items, activeVisibilityFilter);
  const showStepUp = Boolean(
    !isDeletePending &&
      remove.error &&
      isStepUpRequired(remove.error) &&
      activeDeleting &&
      activeDeleting.orgSlug === resolvedOrgSlug &&
      remove.variables?.meetingId === activeDeleting.meetingId &&
      remove.variables?.epoch === activeDeleting.epoch &&
      remove.variables?.orgSlug === resolvedOrgSlug,
  );

  return (
    <section className="mt-10 max-w-5xl border-t pt-6" aria-labelledby={headingId} data-testid="meeting-owner-deletion">
      <h2 id={headingId} className="text-lg font-semibold text-foreground">
        {t('title')}
      </h2>
      <p className="mb-4 mt-1 max-w-3xl text-xs text-muted-foreground">{t('hint')}</p>
      {showStepUp && activeDeleting && (
        <div className="mb-4" data-testid="meeting-owner-step-up">
          <StepUpPrompt
            key={`${activeDeleting.meetingId}:${activeDeleting.epoch}`}
            action={t('stepUp')}
            onVerified={handleStepUpVerified}
            onCancel={() => {
              if (deleteInFlightRef.current || isDeletePending) return;
              deleteEpochRef.current += 1;
              remove.reset();
              setDeleting(null);
            }}
          />
        </div>
      )}
      {list.isFetching && !list.data ? (
        <TableSkeleton columns={6} />
      ) : list.error ? (
        <ErrorText>{errorMessage(list.error)}</ErrorText>
      ) : items.length === 0 ? (
        // An emptied later page is not an empty organization: explain politely and offer Previous / First controls.
        isOwnerDeletionEmptiedLaterPage(activePages, items.length) ? (
          <p
            role="status"
            aria-live="polite"
            className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
            data-testid="meeting-owner-emptied-page"
          >
            {t('workbench.emptiedPage', { page: String(pageNumber) })}
          </p>
        ) : (
          <Empty title={t('empty')} />
        )
      ) : (
        <>
          <div
            className="mb-3 flex flex-wrap items-center gap-2"
            role="group"
            aria-label={t('workbench.visibilityFilterLabel')}
            data-testid="meeting-owner-visibility-filters"
          >
            {OWNER_DELETION_VISIBILITY_FILTERS.map((filter) => {
              const active = activeVisibilityFilter === filter;
              return (
                <Button
                  key={filter}
                  type="button"
                  size="sm"
                  variant={active ? 'secondary' : 'outline'}
                  aria-pressed={active}
                  className="min-h-11 sm:min-h-9"
                  onClick={() => setVisibilityFilter(filter)}
                  data-testid={`meeting-owner-filter-${filter}`}
                >
                  {t(`workbench.filter.${filter}`, { count: String(visibilityCounts[filter]) })}
                </Button>
              );
            })}
          </div>
          {visibleItems.length === 0 ? (
            <p
              role="status"
              aria-live="polite"
              className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
              data-testid="meeting-owner-filter-empty"
            >
              {t('workbench.filterEmpty')}
            </p>
          ) : (
            <DataTable head={[t('columns.startedAt'), t('columns.recorder'), t('columns.visibility'), t('columns.status'), t('columns.retention'), t('columns.actions')]}>
              {visibleItems.map((m) => (
                <TableRow key={m.id} data-testid="meeting-owner-row">
                  <TableCell className="text-sm text-foreground tabular-nums">{safeDateTime(m.startedAt)}</TableCell>
                  <TableCell className="text-sm text-foreground">{safeRecorderName(m.recorderUserId)}</TableCell>
                  <TableCell>
                    <Badge variant={m.visibility === 'attendees' ? 'secondary' : 'outline'}>{t(`visibility.${m.visibility}`)}</Badge>
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">{t(`status.${m.status}`)}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    <span className="block">{t('retentionAudio', { date: safeDate(m.audioRetentionDate) })}</span>
                    {m.videoRetentionDate && <span className="block">{t('retentionVideo', { date: safeDate(m.videoRetentionDate) })}</span>}
                    <span className="block">{m.textRetentionDate ? t('retentionText', { date: safeDate(m.textRetentionDate) }) : t('retentionTextKept')}</span>
                  </TableCell>
                  <TableCell>
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      className="min-h-11 sm:min-h-9"
                      loading={isDeletePending && activeDeleting?.meetingId === m.id}
                      disabled={isDeletePending}
                      onClick={() => {
                        if (deleteInFlightRef.current || isDeletePending) return;
                        if (activeDeleting && activeDeleting.meetingId !== m.id) {
                          deleteEpochRef.current += 1;
                          remove.reset();
                          setDeleting(null);
                        }
                        setConfirming(m);
                      }}
                    >
                      {t('delete')}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </DataTable>
          )}
        </>
      )}
      {(next || activePages.length > 0) && (
        <div className="mt-3 flex flex-wrap items-center gap-2" data-testid="meeting-owner-pagination">
          <span className="text-xs tabular-nums text-muted-foreground" data-testid="meeting-owner-page-indicator">
            {t('workbench.pageIndicator', { page: String(pageNumber) })}
          </span>
          {activePages.length > 0 && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 sm:min-h-9"
              disabled={paginationDisabled}
              onClick={() => goToPages([])}
              data-testid="meeting-owner-first"
            >
              {t('first')}
            </Button>
          )}
          {activePages.length > 0 && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 sm:min-h-9"
              disabled={paginationDisabled}
              onClick={() => goToPages(popOwnerDeletionPage(activePages))}
              data-testid="meeting-owner-prev"
            >
              {t('workbench.previous')}
            </Button>
          )}
          {next && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 sm:min-h-9"
              disabled={paginationDisabled}
              onClick={() => goToPages([...activePages, next])}
              data-testid="meeting-owner-next"
            >
              {t('next')}
            </Button>
          )}
        </div>
      )}
      <ConfirmDialog
        open={activeConfirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        title={t('confirmTitle')}
        description={
          activeConfirming
            ? t('confirmBody', {
                date: safeDateTime(activeConfirming.startedAt),
                recorder: safeRecorderName(activeConfirming.recorderUserId),
              })
            : ''
        }
        confirm={t('confirm')}
        destructive
        onConfirm={handleConfirmDelete}
      />
    </section>
  );
}
