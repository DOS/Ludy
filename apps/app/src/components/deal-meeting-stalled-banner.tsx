// SPDX-License-Identifier: AGPL-3.0-only
// Deal-Stalled / Next-Step Meeting Risk Banner (#12445): mounted inside LinkedMeetings for deals.
// Evaluates cached deal + linked meetings using Vietnam UTC+7 day boundaries with zero extra RPCs on mount,
// offers 1-click inline human-approved follow-up task creation (crm.activities.create) and Vy follow-up handoff
// (or AI-off deterministic clipboard starter), and enforces read-only viewer gating and org/epoch fencing.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale } from 'use-intl';
import {
  CRM_ACTIVITY_SUMMARY_MAX,
  CRM_ACTIVITY_TITLE_MAX,
  type MeetingOfTarget,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import {
  buildDealFollowUpEmailStarter,
  buildSuggestedFollowUpTaskTitle,
  evaluateDealMeetingRisk,
  getDealFinanceBridgeCopy,
  resolveBridgeLocale,
  sanitizeBridgeText,
  validateIsoCalendarDay,
} from '../lib/meeting-deal-finance-bridge.ts';
import { copyHandoffText } from '../lib/meeting-handoffs-workbench.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';
import { DateInput } from './date-input.tsx';
import { ErrorText } from './ui.tsx';

const WRITABLE_ORG_ROLES: ReadonlySet<string> = new Set(['owner', 'admin', 'member']);

export interface DealMeetingStalledBannerProps {
  slug: string;
  dealId: string;
  partyId?: string | undefined;
  orgId?: string | undefined;
  orgRole: string | null | undefined;
  currentUserId?: string | null | undefined;
  meetings: readonly MeetingOfTarget[];
  now?: Date | undefined;
}

interface CreateFollowUpTaskVars {
  partyId: string;
  dealId: string;
  title: string;
  dueDate: string;
  summary: string;
  scopeKey: string;
  slug: string;
  orgId: string;
  startedOrg: string | null;
  cacheEpoch: number;
  epoch: number;
}

export function DealMeetingStalledBanner({
  slug,
  dealId,
  partyId,
  orgId = '',
  orgRole,
  currentUserId,
  meetings,
  now,
}: DealMeetingStalledBannerProps) {
  const locale = resolveBridgeLocale(useLocale());
  const copy = getDealFinanceBridgeCopy(locale).stalled;
  const baseId = useId();
  const formId = `${baseId}-task-form`;
  const titleId = `${baseId}-task-title`;
  const dueId = `${baseId}-task-due`;

  const canWrite = typeof orgRole === 'string' && WRITABLE_ORG_ROLES.has(orgRole.trim());
  const scopeKey = `${slug}\u0000${orgId}\u0000${dealId}`;

  // Reuse cached crm.deals.get already populated by DealSheet: zero extra RPC on mount.
  const dealQuery = useQuery({
    ...orpc.crm.deals.get.queryOptions({ input: { dealId } }),
    enabled: false,
  });
  const deal = dealQuery.data ?? null;

  // Reuse cached me.get populated by the authenticated app shell / LinkedMeetings so the recorder-only
  // Vy `#handoff-followup` link is only shown when the current user recorded the linked meeting (zero extra RPC).
  const cachedMeQuery = useQuery({
    ...orpc.me.get.queryOptions(),
    enabled: false,
  });
  const effectiveUserId =
    typeof currentUserId === 'string' && currentUserId.trim() !== ''
      ? currentUserId.trim()
      : typeof cachedMeQuery.data?.userId === 'string' && cachedMeQuery.data.userId.trim() !== ''
        ? cachedMeQuery.data.userId.trim()
        : null;

  const riskResult = useMemo(
    () =>
      evaluateDealMeetingRisk({
        deal: deal
          ? {
              id: deal.id,
              partyId: deal.partyId,
              partyName: deal.partyName,
              title: deal.title,
              stageKind: deal.stageKind,
              expectedClose: deal.expectedClose,
              updatedAt: deal.updatedAt,
              closedAt: deal.closedAt,
            }
          : null,
        // Note: MeetingOfTarget carries published counts only (not summary/decision text), so
        // unresolved_pricing_objection is evaluated on MeetingEcosystemHub where published minutes are loaded.
        meetings: meetings.map((m) => ({
          meetingId: m.meetingId,
          title: m.title,
          startedAt: m.startedAt,
          openItems: m.openItems,
          decisions: m.decisions,
        })),
        now,
        locale,
      }),
    [deal, meetings, now, locale],
  );

  const defaultTaskTitle = useMemo(
    () => buildSuggestedFollowUpTaskTitle(riskResult.latestMeeting?.title, locale),
    [riskResult.latestMeeting?.title, locale],
  );

  const [formOpen, setFormOpen] = useState(false);
  const [taskTitle, setTaskTitle] = useState(defaultTaskTitle);
  const [taskDueDate, setTaskDueDate] = useState(riskResult.suggestedDueDate);
  const [taskError, setTaskError] = useState<string | null>(null);
  const [taskSaved, setTaskSaved] = useState(false);
  const [liveStatus, setLiveStatus] = useState<string>('');

  const { state: copyState, run: runCopy, reset: resetCopy } = useCopyFeedback(copyHandoffText);

  const mountedRef = useRef(true);
  const editedRef = useRef(false);
  const submittingRef = useRef(false);
  const submitEpochRef = useRef(0);
  const activeScopeRef = useRef(scopeKey);
  const activeSlugRef = useRef(slug);
  const activeOrgIdRef = useRef(orgId);
  const prevScopeRef = useRef(scopeKey);
  const resetMutationRef = useRef<() => void>(() => undefined);
  const toggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const wasFormOpenRef = useRef(false);

  useEffect(() => {
    if (editedRef.current) return;
    setTaskTitle(defaultTaskTitle);
    setTaskDueDate(riskResult.suggestedDueDate);
  }, [defaultTaskTitle, riskResult.suggestedDueDate]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submitEpochRef.current += 1;
      submittingRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeScopeRef.current = scopeKey;
    activeSlugRef.current = slug;
    activeOrgIdRef.current = orgId;
    if (prevScopeRef.current === scopeKey) return;
    prevScopeRef.current = scopeKey;
    submitEpochRef.current += 1;
    submittingRef.current = false;
    editedRef.current = false;
    setFormOpen(false);
    setTaskError(null);
    setTaskSaved(false);
    setLiveStatus('');
    resetCopy();
    resetMutationRef.current();
  }, [scopeKey, slug, orgId, resetCopy]);

  useEffect(() => {
    if (formOpen) {
      wasFormOpenRef.current = true;
      titleInputRef.current?.focus();
    } else if (wasFormOpenRef.current) {
      wasFormOpenRef.current = false;
      toggleBtnRef.current?.focus();
    }
  }, [formOpen]);

  const isSameScope = (vars: CreateFollowUpTaskVars): boolean => {
    if (!mountedRef.current) return false;
    if (getCurrentOrg() !== vars.startedOrg) return false;
    if (getCacheEpoch(queryClient) !== vars.cacheEpoch) return false;
    if (activeScopeRef.current !== vars.scopeKey) return false;
    if (activeSlugRef.current !== vars.slug) return false;
    if (vars.orgId !== '' && activeOrgIdRef.current !== vars.orgId) return false;
    if (submitEpochRef.current !== vars.epoch) return false;
    return true;
  };

  const createTaskMutation = useMutation({
    mutationFn: async (vars: CreateFollowUpTaskVars) =>
      orpc.crm.activities.create.call({
        partyId: vars.partyId,
        dealId: vars.dealId,
        kind: 'note',
        outcome: 'follow_up_needed',
        title: vars.title,
        summary: vars.summary,
        nextStepText: vars.title,
        ...(vars.dueDate ? { nextStepDueOn: vars.dueDate } : {}),
        createNextStepTask: true,
      }),
    onSuccess: (_res, vars) => {
      if (getCurrentOrg() === vars.startedOrg && getCacheEpoch(queryClient) === vars.cacheEpoch) {
        void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.timeline.key({ input: { dealId: vars.dealId } }) });
        void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.get.key({ input: { dealId: vars.dealId } }) });
        void queryClient.invalidateQueries({ queryKey: orpc.crm.activities.byParty.key({ input: { partyId: vars.partyId } }) });
        void queryClient.invalidateQueries({ queryKey: orpc.parties.timeline.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.tasks.key() });
      }
      if (!isSameScope(vars)) return;
      setTaskSaved(true);
      setFormOpen(false);
      setTaskError(null);
      setLiveStatus(copy.taskCreatedToast);
      toast(copy.taskCreatedToast, 'success');
    },
    onError: (err, vars) => {
      if (!isSameScope(vars)) return;
      setTaskError(errorMessage(err));
    },
    onSettled: (_data, _err, vars) => {
      if (submitEpochRef.current === vars.epoch) {
        submittingRef.current = false;
      }
    },
  });

  useEffect(() => {
    resetMutationRef.current = createTaskMutation.reset;
  }, [createTaskMutation.reset]);

  if (riskResult.risk === 'none' || !riskResult.latestMeeting) {
    return null;
  }

  const latestMeeting = riskResult.latestMeeting;
  const latestMeetingRecord = latestMeeting
    ? meetings.find((m) => m.meetingId === latestMeeting.meetingId) ?? null
    : null;
  const canOpenVyFollowup = Boolean(
    effectiveUserId &&
      latestMeetingRecord?.recorderUserId &&
      latestMeetingRecord.recorderUserId === effectiveUserId,
  );
  const resolvedPartyId = (deal?.partyId ?? partyId ?? '').trim();
  const isHigh = riskResult.risk === 'high';
  const isPending = createTaskMutation.isPending && createTaskMutation.variables?.scopeKey === scopeKey;

  const handleTaskSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!canWrite || submittingRef.current || isPending) return;
    if (!resolvedPartyId) {
      setTaskError(copy.taskPartyMissingError);
      return;
    }
    const cleanTitle = sanitizeBridgeText(taskTitle, CRM_ACTIVITY_TITLE_MAX);
    if (!cleanTitle) {
      setTaskError(copy.taskTitleRequiredError);
      titleInputRef.current?.focus();
      return;
    }
    const cleanDue = validateIsoCalendarDay(taskDueDate) ?? '';
    const reasonSummary = riskResult.reasons.map((code) => copy.reasons[code]).join('; ');
    const summary = sanitizeBridgeText(
      `${reasonSummary} (${sanitizeBridgeText(latestMeeting.title, 140)})`,
      CRM_ACTIVITY_SUMMARY_MAX,
    );

    submittingRef.current = true;
    const epoch = ++submitEpochRef.current;
    setTaskError(null);
    createTaskMutation.mutate({
      partyId: resolvedPartyId,
      dealId,
      title: cleanTitle,
      dueDate: cleanDue,
      summary,
      scopeKey,
      slug,
      orgId,
      startedOrg: getCurrentOrg(),
      cacheEpoch: getCacheEpoch(queryClient),
      epoch,
    });
  };

  const handleCopyStarter = () => {
    const starter = buildDealFollowUpEmailStarter({
      locale,
      dealTitle: deal?.title,
      partyName: deal?.partyName,
      meetingTitle: latestMeeting.title,
      meetingDay: riskResult.latestMeetingDay,
      primaryReason: riskResult.primaryReason,
    });
    runCopy(starter);
  };

  const summaryBits: string[] = [];
  if (riskResult.daysSinceLatestMeeting !== null) {
    summaryBits.push(copy.summaryDaysSince(riskResult.daysSinceLatestMeeting, sanitizeBridgeText(latestMeeting.title, 120)));
  }
  if (riskResult.totalOpenItems > 0) {
    summaryBits.push(copy.summaryOpenItems(riskResult.totalOpenItems));
  }
  if (riskResult.daysPastExpectedClose !== null && riskResult.daysPastExpectedClose > 0) {
    summaryBits.push(copy.summaryPastClose(riskResult.daysPastExpectedClose));
  }

  return (
    <Alert
      variant={isHigh ? 'destructive' : 'default'}
      role={isHigh ? 'alert' : 'status'}
      className={
        isHigh
          ? 'border-destructive/40 bg-destructive/10 p-3 text-sm text-foreground'
          : 'border-warning/40 bg-warning/10 p-3 text-sm text-foreground'
      }
      data-testid="deal-meeting-stalled-banner"
      data-risk-level={riskResult.risk}
    >
      <AlertDescription className="space-y-2.5 text-foreground">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={isHigh ? 'destructive' : 'warning'} data-testid="deal-stalled-severity-badge">
            {isHigh ? copy.highBadge : copy.warningBadge}
          </Badge>
          <span className="text-xs font-semibold text-foreground">{copy.heading}</span>
          {taskSaved && (
            <Badge variant="secondary" data-testid="deal-stalled-task-saved-badge">
              {copy.taskCreatedBadge}
            </Badge>
          )}
        </div>

        <div className="flex flex-wrap gap-1.5">
          {riskResult.reasons.map((code) => (
            <Badge key={code} variant="outline" data-testid={`deal-stalled-reason-${code}`}>
              {copy.reasons[code]}
            </Badge>
          ))}
        </div>

        {summaryBits.length > 0 && (
          <p className="text-xs text-muted-foreground" data-testid="deal-stalled-summary">
            {summaryBits.join(' ')}
          </p>
        )}

        {canWrite ? (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                ref={toggleBtnRef}
                type="button"
                size="sm"
                variant={formOpen ? 'outline' : 'default'}
                className={PHONE_TARGET}
                aria-expanded={formOpen}
                aria-controls={formOpen ? formId : undefined}
                onClick={() => {
                  setTaskError(null);
                  setFormOpen((prev) => !prev);
                }}
                data-testid="deal-stalled-create-task-toggle"
              >
                {formOpen ? copy.hideTaskButton : copy.createTaskButton}
              </Button>
              {canOpenVyFollowup && (
                <Link
                  to="/$slug/meetings/$id"
                  params={{ slug, id: latestMeeting.meetingId }}
                  hash="handoff-followup"
                  className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}
                  data-testid="deal-stalled-vy-followup"
                >
                  {copy.vyFollowUpButton}
                </Link>
              )}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={PHONE_TARGET}
                onClick={handleCopyStarter}
                data-testid="deal-stalled-copy-starter"
              >
                {copy.copyStarterButton}
              </Button>
            </div>

            {formOpen && (
              <form
                id={formId}
                onSubmit={handleTaskSubmit}
                className="space-y-2.5 rounded-md border border-border/80 bg-card p-3"
                data-testid="deal-stalled-task-form"
              >
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor={titleId}>{copy.taskTitleLabel}</Label>
                    <Input
                      ref={titleInputRef}
                      id={titleId}
                      value={taskTitle}
                      maxLength={CRM_ACTIVITY_TITLE_MAX}
                      disabled={isPending}
                      onChange={(e) => {
                        editedRef.current = true;
                        setTaskTitle(e.target.value);
                        if (taskError) setTaskError(null);
                      }}
                      className={PHONE_TARGET}
                      data-testid="deal-stalled-task-title"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={dueId}>{copy.taskDueDateLabel}</Label>
                    <DateInput
                      id={dueId}
                      value={taskDueDate}
                      disabled={isPending}
                      onChange={(nextVal) => {
                        editedRef.current = true;
                        setTaskDueDate(nextVal);
                      }}
                      inputClassName={PHONE_TARGET}
                      data-testid="deal-stalled-task-due"
                    />
                  </div>
                </div>

                {taskError && <ErrorText>{taskError}</ErrorText>}

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="submit"
                    size="sm"
                    className={PHONE_TARGET}
                    loading={isPending}
                    disabled={isPending}
                    data-testid="deal-stalled-task-submit"
                  >
                    {copy.taskSubmitButton}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className={PHONE_TARGET}
                    disabled={isPending}
                    onClick={() => setFormOpen(false)}
                    data-testid="deal-stalled-task-cancel"
                  >
                    {copy.taskCancelButton}
                  </Button>
                </div>
              </form>
            )}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground" data-testid="deal-stalled-viewer-note">
            {copy.viewerReadOnlyNote}
          </p>
        )}

        <div role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="deal-stalled-live-status">
          {copyState === 'copied'
            ? copy.copiedStarterStatus
            : copyState === 'failed'
              ? copy.copyStarterFailedStatus
              : liveStatus}
        </div>
      </AlertDescription>
    </Alert>
  );
}
