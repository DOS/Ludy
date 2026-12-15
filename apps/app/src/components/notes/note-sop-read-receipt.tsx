// SPDX-License-Identifier: AGPL-3.0-only
// SOP Read-Receipt banner & manager/author completion tracker dialog for active shared org SOPs
// (Wave 19B Slice 4, Refs #8781, Refs #8774).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type {
  NoteSopAckMemberItem,
  NoteSopAckStatus,
  NoteSopAckSummary,
  NoteSummary,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { useFormat } from '../../i18n/provider.tsx';
import { clientForOrg, errorMessage, orpc } from '../../lib/api.ts';
import { toast } from '../../lib/toast.ts';
import { refreshNotes } from '../notes-panel.tsx';
import { ErrorText } from '../ui.tsx';

export const ACK_TRACKER_TABS = ['all', 'current', 'outdated', 'pending'] as const;
export type AckTrackerTab = (typeof ACK_TRACKER_TABS)[number];

export interface AckMemberGroups {
  current: NoteSopAckMemberItem[];
  outdated: NoteSopAckMemberItem[];
  pending: NoteSopAckMemberItem[];
}

/** Groups ack breakdown members into current, outdated, and pending buckets in one pass. */
export function groupAckMembersByStatus(members: readonly NoteSopAckMemberItem[]): AckMemberGroups {
  const groups: AckMemberGroups = { current: [], outdated: [], pending: [] };
  for (const m of members) {
    groups[m.status].push(m);
  }
  return groups;
}

/** Computes a clamped 0..100 integer completion percentage for read-receipt progress displays. */
export function computeAckCompletionPercent(ackedCurrent: number, totalMembers: number): number {
  if (totalMembers <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((ackedCurrent / totalMembers) * 100)));
}

export interface NoteSopReadReceiptProps {
  note: Pick<NoteSummary, 'id' | 'visibility' | 'docKind' | 'sopStatus' | 'deletedAt' | 'revision'>;
  slug: string;
  role: string | undefined;
  /** Compact inline layout for the Wave 20 slim SOP pill strip. */
  inline?: boolean | undefined;
  /** Optional initial ack summary for deterministic SSR/unit testing. */
  initialSummary?: NoteSopAckSummary | null | undefined;
  /** Disables live TanStack queries during static SSR tests. */
  skipLiveQueries?: boolean | undefined;
}

export function NoteSopReadReceipt({
  note,
  slug,
  role,
  inline = false,
  initialSummary,
  skipLiveQueries = false,
}: NoteSopReadReceiptProps) {
  const t = useTranslations('notes.sopReadReceipt');
  const tCommon = useTranslations('common');
  const f = useFormat();
  const queryClient = useQueryClient();

  const writer = role !== undefined && role !== 'viewer';
  const eligible =
    note.visibility === 'org' &&
    note.docKind === 'sop' &&
    note.sopStatus === 'active' &&
    note.deletedAt === null &&
    writer;

  const contextKey = `${slug}:${note.id}`;
  const contextKeyRef = useRef(contextKey);
  contextKeyRef.current = contextKey;
  const [prevContextKey, setPrevContextKey] = useState(contextKey);
  const [trackerOpen, setTrackerOpen] = useState(false);
  const [trackerTab, setTrackerTab] = useState<AckTrackerTab>('all');
  const [ackError, setAckError] = useState<unknown>(null);

  if (contextKey !== prevContextKey) {
    setPrevContextKey(contextKey);
    setTrackerOpen(false);
    setTrackerTab('all');
    setAckError(null);
  }

  const api = useMemo(() => clientForOrg(slug), [slug]);

  const summaryQuery = useQuery({
    ...orpc.notes.sop.ackSummary.queryOptions({ input: { noteId: note.id } }),
    enabled: eligible && !skipLiveQueries,
  });

  const summary: NoteSopAckSummary | null = summaryQuery.data ?? initialSummary ?? null;

  const ackMutation = useMutation({
    mutationFn: async (vars: { contextKey: string; noteId: string; targetRevision: number }) => {
      return api.notes.sop.acknowledge({ noteId: vars.noteId, revision: vars.targetRevision });
    },
    onSuccess: async (done, vars) => {
      if (vars.contextKey !== contextKeyRef.current) return;
      setAckError(null);
      await queryClient.invalidateQueries({ queryKey: orpc.notes.sop.ackSummary.key({ input: { noteId: vars.noteId } }) });
      void refreshNotes();
      toast(t('acknowledgedToast', { rev: String(done.acknowledgedRevision) }), 'success');
    },
    onError: (err, vars) => {
      if (vars.contextKey !== contextKeyRef.current) return;
      setAckError(err);
      // If revision moved concurrently (409), refresh summary so the member immediately sees the newest version.
      void summaryQuery.refetch();
    },
  });

  const memberGroups = useMemo(
    () => groupAckMembersByStatus(summary?.members ?? []),
    [summary?.members],
  );

  if (!eligible) return null;
  if (!summary && summaryQuery.isPending && !skipLiveQueries) return null;
  if (!summary) {
    return summaryQuery.error ? <ErrorText>{errorMessage(summaryQuery.error)}</ErrorText> : null;
  }

  const { myAck } = summary;
  const currentRev = summary.currentRevision;
  const canInspectTracker = Array.isArray(summary.members);
  const completionPct = computeAckCompletionPercent(summary.acknowledgedCurrentCount, summary.totalMembers);

  const visibleGroups: ReadonlyArray<{ status: NoteSopAckStatus; items: readonly NoteSopAckMemberItem[] }> = (
    [
      { status: 'current' as const, items: memberGroups.current },
      { status: 'outdated' as const, items: memberGroups.outdated },
      { status: 'pending' as const, items: memberGroups.pending },
    ] as const
  ).filter((g) => trackerTab === 'all' || trackerTab === g.status);

  return (
    <div
      data-testid="note-sop-read-receipt"
      className={inline ? 'flex flex-wrap items-center gap-2' : 'space-y-2 border-t border-border/60 pt-2.5'}
    >
      {myAck?.status === 'outdated' && (
        <div
          role="status"
          data-testid="note-sop-ack-outdated-banner"
          className={
            inline
              ? 'inline-flex flex-wrap items-center gap-1.5 rounded-full border border-warning/40 bg-warning/10 px-2.5 py-0.5 text-xs'
              : 'flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs'
          }
        >
          <div className="flex min-w-0 items-center gap-1.5 text-foreground">
            <ProjectIcon name="alertTriangle" className="size-3.5 shrink-0 text-warning" />
            <span>
              {t('outdatedWarning', {
                oldRev: String(myAck.acknowledgedRevision ?? 1),
                currentRev: String(currentRev),
              })}
            </span>
          </div>
          <Button
            type="button"
            size={inline ? 'xs' : 'sm'}
            variant="default"
            loading={ackMutation.isPending}
            disabled={ackMutation.isPending}
            onClick={() => ackMutation.mutate({ contextKey, noteId: note.id, targetRevision: currentRev })}
            data-testid="note-sop-reack-btn"
            className="shrink-0 max-md:min-h-11"
          >
            <ProjectIcon name="check" className="size-3.5" />
            <span>{t('reacknowledgeButton')}</span>
          </Button>
        </div>
      )}

      <div className={inline ? 'flex flex-wrap items-center gap-1.5' : 'flex flex-wrap items-center justify-between gap-2'}>
        <div className="flex flex-wrap items-center gap-1.5">
          {myAck?.status === 'pending' && (
            <Button
              type="button"
              size={inline ? 'xs' : 'sm'}
              variant="default"
              loading={ackMutation.isPending}
              disabled={ackMutation.isPending}
              onClick={() => ackMutation.mutate({ contextKey, noteId: note.id, targetRevision: currentRev })}
              data-testid="note-sop-ack-btn"
              className="max-md:min-h-11"
            >
              <ProjectIcon name="check" className="size-3.5" />
              <span>{t('acknowledgeButton')}</span>
            </Button>
          )}

          {myAck?.status === 'current' && (
            <div className="flex flex-wrap items-center gap-1.5" data-testid="note-sop-ack-current-state">
              <Badge variant="success" className="gap-1" data-testid="note-sop-ack-current-badge">
                <ProjectIcon name="check" className="size-3" />
                <span>{t('acknowledgedBadge', { rev: String(myAck.acknowledgedRevision ?? currentRev) })}</span>
              </Badge>
              {myAck.acknowledgedAt && !inline && (
                <span className="text-subtle-foreground tabular-nums">
                  {t('acknowledgedOn', { date: f.date(myAck.acknowledgedAt) })}
                </span>
              )}
            </div>
          )}
        </div>

        {canInspectTracker ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => setTrackerOpen(true)}
            data-testid="note-sop-ack-tracker-trigger"
            className="gap-1.5 rounded-full tabular-nums max-md:min-h-11"
          >
            <ProjectIcon name="users" className="size-3.5" />
            <span>
              {t('trackerPill', {
                acked: String(summary.acknowledgedCurrentCount),
                total: String(summary.totalMembers),
              })}
            </span>
          </Button>
        ) : (
          <span className="text-xs text-subtle-foreground tabular-nums" data-testid="note-sop-ack-summary-count">
            {t('trackerPill', {
              acked: String(summary.acknowledgedCurrentCount),
              total: String(summary.totalMembers),
            })}
          </span>
        )}
      </div>

      {ackError ? <ErrorText>{errorMessage(ackError)}</ErrorText> : null}

      {canInspectTracker && (
        <Dialog open={trackerOpen} onOpenChange={setTrackerOpen}>
          <DialogContent
            closeLabel={tCommon('close')}
            className="sm:max-w-lg"
            data-testid="note-sop-ack-tracker-dialog"
          >
            <DialogHeader>
              <DialogTitle>{t('trackerTitle')}</DialogTitle>
              <DialogDescription>
                {t('trackerDescription', {
                  acked: String(summary.acknowledgedCurrentCount),
                  total: String(summary.totalMembers),
                  rev: String(currentRev),
                })}
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-foreground">
                    {t('trackerProgressLabel', {
                      acked: String(summary.acknowledgedCurrentCount),
                      total: String(summary.totalMembers),
                    })}
                  </span>
                  <span className="text-muted-foreground tabular-nums">{completionPct}%</span>
                </div>
                <div
                  className="h-2 w-full overflow-hidden rounded-full bg-muted"
                  role="progressbar"
                  aria-valuenow={completionPct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-label={t('trackerProgressAria')}
                >
                  <div
                    className={completionPct === 100 ? 'h-full bg-success transition-all' : 'h-full bg-primary transition-all'}
                    style={{ width: `${completionPct}%` }}
                  />
                </div>
              </div>

              <div role="group" aria-label={t('trackerFilterLabel')} className="flex flex-wrap items-center gap-1.5">
                {ACK_TRACKER_TABS.map((tab) => {
                  const active = trackerTab === tab;
                  const count =
                    tab === 'all'
                      ? summary.totalMembers
                      : tab === 'current'
                        ? summary.acknowledgedCurrentCount
                        : tab === 'outdated'
                          ? summary.acknowledgedOutdatedCount
                          : summary.pendingCount;
                  return (
                    <Button
                      key={tab}
                      type="button"
                      size="xs"
                      variant={active ? 'default' : 'outline'}
                      aria-pressed={active}
                      onClick={() => setTrackerTab(tab)}
                      data-testid={`note-sop-tracker-tab-${tab}`}
                      className="rounded-full max-md:min-h-11"
                    >
                      <span>{t(`trackerTabs.${tab}`)}</span>
                      <span className="tabular-nums opacity-80">({count})</span>
                    </Button>
                  );
                })}
              </div>

              <div className="max-h-72 space-y-3 overflow-y-auto pr-1">
                {visibleGroups.map((group) => (
                  <div key={group.status} className="space-y-1.5" data-testid={`note-sop-tracker-group-${group.status}`}>
                    <h3 className="text-xs font-semibold text-muted-foreground">
                      {t(`trackerGroups.${group.status}`, { count: String(group.items.length) })}
                    </h3>
                    {group.items.length === 0 ? (
                      <p className="text-xs text-subtle-foreground">{t('trackerEmptyGroup')}</p>
                    ) : (
                      <ul className="divide-y divide-border rounded-lg border border-border bg-card">
                        {group.items.map((member) => (
                          <li
                            key={member.userId}
                            data-testid={`note-sop-tracker-member-${member.userId}`}
                            className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                          >
                            <div className="min-w-0">
                              <p className="truncate font-medium text-foreground">
                                {member.name ?? t('unknownMember')}
                              </p>
                              <p className="text-xs text-subtle-foreground">{member.role}</p>
                            </div>
                            <div className="flex items-center gap-1.5">
                              {member.status === 'current' && (
                                <Badge variant="success" className="tabular-nums">
                                  {member.acknowledgedAt
                                    ? t('memberCurrentWithDate', {
                                        rev: String(member.acknowledgedRevision ?? currentRev),
                                        date: f.date(member.acknowledgedAt),
                                      })
                                    : t('memberCurrent', { rev: String(member.acknowledgedRevision ?? currentRev) })}
                                </Badge>
                              )}
                              {member.status === 'outdated' && (
                                <Badge variant="warning" className="tabular-nums">
                                  {t('memberOutdated', { rev: String(member.acknowledgedRevision ?? 1) })}
                                </Badge>
                              )}
                              {member.status === 'pending' && (
                                <Badge variant="outline">{t('memberPending')}</Badge>
                              )}
                            </div>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setTrackerOpen(false)}
                className="max-md:min-h-11"
              >
                {tCommon('close')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
