// SPDX-License-Identifier: AGPL-3.0-only
// Compact, calm collapsible Post-Meeting 1-Click Follow-Up & Handoff Cockpit (#12685, 4G-1).
// Mounted below <MeetingContextBridge /> on Meeting Detail (Summary tab).
// Zero extra RPCs on mount (passive TanStack Query cache observers + already-loaded postHubInput),
// 100% AI-off compatible, fail-closed RBAC for viewers/unknown roles, and 1-click wiring to existing Ludy surfaces.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useLocale } from 'use-intl';
import type {
  MeetingLink,
  MeetingResults,
  QuoteSummary,
  SignEnvelopeBySourceItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import { orpc } from '../lib/api.ts';
import type { MeetingDetailTab } from '../lib/meeting-detail-tab.ts';
import type { PostMeetingHubAnchor, PostMeetingQuickShareTab } from '../lib/meeting-post-hub.ts';
import {
  buildMeetingPostCockpitModel,
  focusMeetingLinksSection,
  focusMeetingSmartSuggestStrip,
  getMeetingPostCockpitCopy,
  isCockpitWritableRole,
  pickLatestQuoteSummary,
  pickMeetingMinutesEnvelope,
  resolveCockpitLocale,
  type MeetingPostCockpitAction,
  type MeetingPostCockpitHubSlice,
  type MeetingPostCockpitModules,
  type MeetingPostCockpitStepStatus,
} from '../lib/meeting-post-cockpit.ts';
import { analyzeLinkedEntities, hasPublishedMeetingMinutes } from '../lib/meeting-smart-link-bridge.ts';
import * as orgModules from '../lib/org-modules.ts';
import { ChevronRightIcon } from './meeting-ux-icons.tsx';

export interface MeetingPostCockpitProps {
  slug: string;
  meetingId: string;
  isRecorder: boolean;
  orgRole: string | null | undefined;
  orgId?: string | undefined;
  results: MeetingResults | undefined;
  postHubInput: MeetingPostCockpitHubSlice | null | undefined;
  minutesEsignOn: boolean;
  canCreateMinutesEnvelope: boolean;
  canQuickShare: boolean;
  onJumpToAnchor: (anchorId: PostMeetingHubAnchor) => void;
  onSelectTab: (tab: MeetingDetailTab) => void;
  onOpenLinksSection: () => void;
  onOpenQuickShare?: ((tab: PostMeetingQuickShareTab) => void) | undefined;
  /** Optional route-owned live announcement sink so tab switches that unmount the cockpit still announce reliably. */
  onAnnounce?: ((message: string) => void) | undefined;
  /** Optional controlled collapsed state so tab switches preserve the user's collapse choice within a meeting. */
  collapsed?: boolean | undefined;
  onCollapsedChange?: ((collapsed: boolean) => void) | undefined;
}

const EMPTY_LINKS: readonly MeetingLink[] = [];

function subscribeSafeOrgModules(listener: () => void): () => void {
  try {
    if (typeof orgModules.subscribeOrgModules === 'function') {
      return orgModules.subscribeOrgModules(listener);
    }
  } catch {
    // Ignore missing subscribeOrgModules in minimal unit test mocks.
  }
  return () => undefined;
}

function readSafeCockpitModulesKey(): string {
  try {
    const list = typeof orgModules.installedModules === 'function' ? orgModules.installedModules() : [];
    const set = new Set(Array.isArray(list) ? list : []);
    return `${set.has('crm') ? '1' : '0'}${set.has('projects') ? '1' : '0'}${set.has('sign') ? '1' : '0'}`;
  } catch {
    return '000';
  }
}

function useSafeCockpitModules(): MeetingPostCockpitModules {
  const key = useSyncExternalStore(subscribeSafeOrgModules, readSafeCockpitModulesKey, readSafeCockpitModulesKey);
  return useMemo<MeetingPostCockpitModules>(
    () => ({
      crm: key[0] === '1',
      projects: key[1] === '1',
      sign: key[2] === '1',
    }),
    [key],
  );
}

function stepStatusBadgeVariant(status: MeetingPostCockpitStepStatus): 'success' | 'warning' | 'secondary' {
  if (status === 'done') return 'success';
  if (status === 'needs_review') return 'warning';
  return 'secondary';
}

export function MeetingPostCockpit({
  slug,
  meetingId,
  isRecorder,
  orgRole,
  orgId = '',
  results,
  postHubInput,
  minutesEsignOn,
  canCreateMinutesEnvelope,
  canQuickShare,
  onJumpToAnchor,
  onSelectTab,
  onOpenLinksSection,
  onOpenQuickShare,
  onAnnounce,
  collapsed,
  onCollapsedChange,
}: MeetingPostCockpitProps) {
  const locale = resolveCockpitLocale(useLocale());
  const copy = getMeetingPostCockpitCopy(locale);
  const installed = useSafeCockpitModules();
  const canWrite = isCockpitWritableRole(orgRole);
  const headingId = useId();
  const panelId = useId();

  const scopeKey = `${slug}\u0000${orgId}\u0000${meetingId}`;
  const [collapsedScope, setCollapsedScope] = useState<{ scopeKey: string; collapsed: boolean } | null>(null);
  const [announcementState, setAnnouncementState] = useState<{ scopeKey: string; message: string; seq: number } | null>(
    null,
  );
  const pendingFocusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (pendingFocusTimerRef.current !== null) {
        clearTimeout(pendingFocusTimerRef.current);
        pendingFocusTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (pendingFocusTimerRef.current !== null) {
      clearTimeout(pendingFocusTimerRef.current);
      pendingFocusTimerRef.current = null;
    }
  }, [scopeKey]);

  const isOpen =
    collapsed !== undefined
      ? !collapsed
      : collapsedScope?.scopeKey === scopeKey
        ? !collapsedScope.collapsed
        : true;
  const visibleAnnouncement = announcementState?.scopeKey === scopeKey ? announcementState.message : '';
  const visibleAnnouncementSeq = announcementState?.scopeKey === scopeKey ? announcementState.seq : 0;

  // Passive cache observers only (enabled: false -> 0 extra RPCs on mount).
  // Always spread the real oRPC queryOptions on live keys so an enabled sibling's invalidation/refetch
  // runs the real queryFn rather than a placeholder.
  const orgAppsQuery = useQuery({
    ...orpc.org.apps.queryOptions(),
    enabled: false,
  });
  const modules = useMemo<MeetingPostCockpitModules>(() => {
    const apps =
      !orgAppsQuery.isError && Array.isArray(orgAppsQuery.data?.apps) ? orgAppsQuery.data.apps : null;
    const isEffective = (appId: string, fallback: boolean): boolean => {
      if (!fallback) return false;
      if (!apps) return true;
      const entry = apps.find((app) => app.id === appId);
      return entry === undefined || entry.effective === true;
    };
    return {
      crm: isEffective('crm', installed.crm),
      projects: isEffective('projects', installed.projects),
      sign: isEffective('sign', installed.sign),
    };
  }, [installed.crm, installed.projects, installed.sign, orgAppsQuery.isError, orgAppsQuery.data]);

  const linksQuery = useQuery({
    ...orpc.meetings.links.list.queryOptions({ input: { meetingId } }),
    enabled: false,
  });
  const linksLoaded = linksQuery.isSuccess && !linksQuery.isError && Array.isArray(linksQuery.data);
  const links = linksLoaded ? linksQuery.data : EMPTY_LINKS;
  const linked = useMemo(() => analyzeLinkedEntities(links), [links]);
  const linkedDealId = linked.deal?.targetId ?? '';

  const canObserveQuotes = modules.crm && linkedDealId !== '' && canWrite;
  const quotesQuery = useQuery(
    canObserveQuotes
      ? {
          ...orpc.crm.quotes.byDeal.queryOptions({ input: { dealId: linkedDealId } }),
          enabled: false,
        }
      : {
          queryKey: ['meetings', 'postCockpit', 'quotesDisabled', meetingId] as const,
          queryFn: async (): Promise<readonly QuoteSummary[] | null> => null,
          enabled: false,
        },
  );
  const latestQuote = useMemo<QuoteSummary | null>(
    () =>
      canObserveQuotes && !quotesQuery.isError && Array.isArray(quotesQuery.data)
        ? pickLatestQuoteSummary(quotesQuery.data)
        : null,
    [canObserveQuotes, quotesQuery.isError, quotesQuery.data],
  );

  const publishedMinutes = hasPublishedMeetingMinutes(results);
  const canObserveSign = modules.sign && minutesEsignOn && publishedMinutes && canWrite;
  const signQuery = useQuery(
    canObserveSign
      ? {
          ...orpc.sign.envelope.by_source.queryOptions({
            input: { sourceKind: 'meeting_minutes', sourceIds: [meetingId] },
          }),
          enabled: false,
        }
      : {
          queryKey: ['meetings', 'postCockpit', 'signDisabled', meetingId] as const,
          queryFn: async (): Promise<{ items?: readonly SignEnvelopeBySourceItem[] } | null> => null,
          enabled: false,
        },
  );
  const signItems =
    canObserveSign && signQuery.data && !Array.isArray(signQuery.data) && Array.isArray(signQuery.data.items)
      ? signQuery.data.items
      : null;
  const minutesEnvelope = useMemo<SignEnvelopeBySourceItem | null>(
    () => (signItems ? pickMeetingMinutesEnvelope(signItems, meetingId) : null),
    [signItems, meetingId],
  );
  // Keep any cached envelope across a failed background refetch, but omit the step while pending or errored without cached data
  // (matching MeetingMinutesSignHandoffOwn, which hides Send and renders null on empty/errored queries).
  const envelopeLoaded =
    canObserveSign &&
    ((signQuery.isSuccess && !signQuery.isError && signItems !== null) || minutesEnvelope !== null);

  const model = useMemo(
    () =>
      buildMeetingPostCockpitModel({
        isRecorder,
        orgRole,
        modules,
        links,
        linksLoaded,
        results,
        latestQuote,
        minutesEnvelope,
        envelopeLoaded,
        minutesEsignOn,
        canCreateMinutesEnvelope: canCreateMinutesEnvelope && !signQuery.isError,
        canQuickShare: canQuickShare && Boolean(onOpenQuickShare),
        postHubInput,
      }),
    [
      isRecorder,
      orgRole,
      modules,
      links,
      linksLoaded,
      results,
      latestQuote,
      minutesEnvelope,
      envelopeLoaded,
      minutesEsignOn,
      canCreateMinutesEnvelope,
      signQuery.isError,
      canQuickShare,
      onOpenQuickShare,
      postHubInput,
    ],
  );

  if (model.isEmpty) {
    return null;
  }

  const announce = (message: string) => {
    if (onAnnounce) {
      onAnnounce(message);
      return;
    }
    setAnnouncementState((prev) => ({ scopeKey, message, seq: (prev?.seq ?? 0) + 1 }));
  };

  const runAction = (action: MeetingPostCockpitAction) => {
    if (action.kind === 'focus_link_record') {
      if (action.preferSuggest && focusMeetingSmartSuggestStrip()) {
        announce(copy.jumpAnnouncement('suggest'));
        return;
      }
      onOpenLinksSection();
      if (pendingFocusTimerRef.current !== null) {
        clearTimeout(pendingFocusTimerRef.current);
        pendingFocusTimerRef.current = null;
      }
      // If the disclosure panel is already expanded and focusable, focus immediately without scheduling a duplicate scroll/focus.
      const focusOutcome = focusMeetingLinksSection();
      if (focusOutcome !== 'panel') {
        pendingFocusTimerRef.current = setTimeout(() => {
          pendingFocusTimerRef.current = null;
          if (!mountedRef.current) return;
          focusMeetingLinksSection();
        }, 0);
      }
      announce(copy.jumpAnnouncement('links'));
      return;
    }

    if (action.kind === 'jump_anchor') {
      onJumpToAnchor(action.anchorId);
      announce(copy.jumpAnnouncement(action.anchorId));
      return;
    }

    if (action.kind === 'select_tab') {
      announce(copy.jumpAnnouncement(action.tab));
      onSelectTab(action.tab);
      return;
    }

    if (onOpenQuickShare) {
      onOpenQuickShare(action.tab);
      announce(copy.jumpAnnouncement(action.tab));
      return;
    }
    onJumpToAnchor('handoff-followup');
    announce(copy.jumpAnnouncement('handoff-followup'));
  };

  const remainingCount = model.progress.total - model.progress.completed;
  const summaryText = model.allDone
    ? copy.progressSummaryAllDone
    : remainingCount > 0
      ? copy.progressSummaryPending(remainingCount)
      : model.pendingData
        ? copy.progressSummaryPendingData
        : copy.progressSummaryAwaitingPublish;

  return (
    <section
      aria-labelledby={headingId}
      className="rounded-xl border border-border bg-card/70 px-3.5 py-3"
      data-testid="meeting-post-cockpit"
      data-open={isOpen ? 'true' : 'false'}
    >
      {!onAnnounce && (
        <div role="status" aria-live="polite" className="sr-only" data-testid="meeting-post-cockpit-live">
          {visibleAnnouncement ? <span key={visibleAnnouncementSeq}>{visibleAnnouncement}</span> : null}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 id={headingId} className="text-xs font-semibold text-foreground">
            {copy.cardTitle}
          </h2>
          <Badge
            variant={model.allDone ? 'success' : 'secondary'}
            className="text-xs tabular-nums"
            data-testid="meeting-post-cockpit-progress"
          >
            {copy.progressCounter(model.progress.completed, model.progress.total)}
          </Badge>
          <span className="text-xs text-muted-foreground" data-testid="meeting-post-cockpit-summary">
            {summaryText}
          </span>
        </div>

        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-expanded={isOpen}
          aria-controls={panelId}
          onClick={() => {
            const nextCollapsed = isOpen;
            if (onCollapsedChange) {
              onCollapsedChange(nextCollapsed);
            } else {
              setCollapsedScope({ scopeKey, collapsed: nextCollapsed });
            }
          }}
          className="h-8 shrink-0 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground max-md:min-h-11"
          data-testid="meeting-post-cockpit-toggle"
        >
          <ChevronRightIcon
            className={cn(
              'size-3.5 shrink-0 transition-transform motion-reduce:transition-none',
              isOpen && 'rotate-90',
            )}
          />
          <span>{isOpen ? copy.toggleCollapse : copy.toggleExpand}</span>
        </Button>
      </div>

      <div
        id={panelId}
        hidden={!isOpen}
        aria-hidden={!isOpen || undefined}
        className="mt-2.5"
        data-testid="meeting-post-cockpit-body"
      >
        <ol className="divide-y divide-border/60 rounded-lg border border-border/70 bg-background/80" data-testid="meeting-post-cockpit-list">
          {model.steps.map((step) => {
            const statusText =
              step.status === 'done'
                ? copy.statusDone
                : step.status === 'needs_review'
                  ? copy.statusNeedsReview
                  : copy.statusReady;

            const secondaryAction = step.secondaryAction;

            return (
              <li
                key={step.id}
                className="flex flex-wrap items-center justify-between gap-2.5 px-3 py-2"
                data-testid={`meeting-post-cockpit-step-${step.id}`}
                data-status={step.status}
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge
                      variant={stepStatusBadgeVariant(step.status)}
                      className="text-xs"
                      data-testid={`meeting-post-cockpit-status-${step.id}`}
                    >
                      {statusText}
                    </Badge>
                    <span className="text-xs font-medium text-foreground">{copy.stepTitle(step)}</span>
                  </div>
                  <p className="text-xs text-muted-foreground">{copy.stepDetail(step)}</p>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  {step.extraQuickShareTabs?.map((tab) => (
                    <Button
                      key={tab}
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="max-md:min-h-11 text-xs"
                      onClick={() => runAction({ kind: 'open_quick_share', tab })}
                      data-testid={`meeting-post-cockpit-quick-${tab}`}
                    >
                      {copy.quickShareTabLabel(tab)}
                    </Button>
                  ))}
                  {secondaryAction && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="max-md:min-h-11 text-xs"
                      onClick={() => runAction(secondaryAction)}
                      data-testid={`meeting-post-cockpit-secondary-${step.id}`}
                    >
                      {copy.secondaryActionLabel(step)}
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant={step.status === 'done' ? 'ghost' : 'outline'}
                    className="max-md:min-h-11 text-xs"
                    onClick={() => runAction(step.primaryAction)}
                    data-testid={`meeting-post-cockpit-action-${step.id}`}
                  >
                    {copy.primaryActionLabel(step)}
                  </Button>
                </div>
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}
