// SPDX-License-Identifier: AGPL-3.0-only
// Mobile recorder draft minutes card: inline summary/decisions editing with optimistic locking, Vy summarize/copy, AI review confirmation, and one-tap publish (issue #4889, Slice 3f).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Text, TextInput, View } from 'react-native';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import { Badge, Banner, Body, PrimaryButton, SecondaryButton, SectionHeading } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  copyMeetingVySummaryToDraft,
  loadMeetingSummaryStatus,
  publishMeetingMinutes,
  reviewMeetingDraft,
  saveMeetingDraftSummary,
  summarizeMeetingWithVy,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  areMeetingTemplatesEqual,
  buildSaveSummaryPayload,
  buildSectionDraftValues,
  builtInSummaryTemplateLabelKey,
  canEditMeetingDraft,
  canPublishMeetingDraft,
  collectUnreadDraftReviewTargets,
  mapVySummaryErrorCode,
  mapVySummaryStatusReasonKey,
  resolveActiveMeetingTemplateLabel,
  resolveMeetingTemplateSections,
  RESULT_DECISION_MAX,
  RESULT_DECISIONS_MAX,
  RESULT_SUMMARY_MAX,
  safeMeetingErrorKey,
  SECTION_TEXT_MAX,
  shouldAutoCopyVySummary,
  type DraftSaveBuildError,
  type MeetingResults,
  type MeetingSummaryStatus,
  type MeetingSummaryTemplate,
  type MeetingVisibility,
  type MinutesTemplateCopy,
  type PinnedMeetingTemplate,
} from './model.ts';

const SUMMARY_STATUS_POLL_MS = 5000;

export interface RefreshedMeetingDraftState {
  results: MeetingResults;
  summaryTemplate: MeetingSummaryTemplate;
  minutesTemplate: MinutesTemplateCopy | null;
}

export interface DraftMinutesCardProps {
  meetingId: string;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  visibility: MeetingVisibility;
  summaryTemplate: MeetingSummaryTemplate;
  minutesTemplate: MinutesTemplateCopy | null;
  hasTranscript: boolean;
  results: MeetingResults;
  isRecorder: boolean;
  role: OrgRole;
  aiEnabled: boolean;
  isReadOnly: boolean;
  isDetailPending: boolean;
  hasLiveResults: boolean;
  hasActiveActionItemEdit?: boolean;
  onRefreshMeeting: () => Promise<RefreshedMeetingDraftState | null>;
  onAfterPublish: () => Promise<void>;
  onSummaryRunReady?: (runId: string) => void;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

function draftValidationMessage(reason: DraftSaveBuildError): string {
  switch (reason) {
    case 'summary-required':
      return t('meetings.detail.draft.validation.summaryRequired');
    case 'summary-too-long':
      return t('meetings.detail.draft.validation.summaryTooLong', { max: String(RESULT_SUMMARY_MAX) });
    case 'section-too-long':
      return t('meetings.detail.draft.validation.sectionTooLong', { max: String(SECTION_TEXT_MAX) });
    case 'decisions-too-many':
      return t('meetings.detail.draft.validation.decisionsTooMany', { max: String(RESULT_DECISIONS_MAX) });
    case 'decision-too-long':
      return t('meetings.detail.draft.validation.decisionTooLong', { max: String(RESULT_DECISION_MAX) });
    case 'invalid-meeting':
      return t('meetings.detail.error.invalidInput');
  }
}

interface EditableDecisionRow {
  key: string;
  text: string;
}

export function DraftMinutesCard(props: DraftMinutesCardProps) {
  const {
    meetingId,
    serverUrl,
    orgSlug,
    userId,
    visibility,
    summaryTemplate,
    minutesTemplate,
    hasTranscript,
    results,
    isRecorder,
    role,
    aiEnabled,
    isReadOnly,
    isDetailPending,
    hasLiveResults,
    hasActiveActionItemEdit = false,
    onRefreshMeeting,
    onAfterPublish,
    onSummaryRunReady,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [isEditingDraft, setIsEditingDraft] = useState(false);
  const [draftSummaryText, setDraftSummaryText] = useState('');
  const [draftSectionValues, setDraftSectionValues] = useState<Record<string, string>>({});
  const [draftDecisionRows, setDraftDecisionRows] = useState<EditableDecisionRow[]>([]);
  const [draftReflowed, setDraftReflowed] = useState(false);
  const [editingBasedOn, setEditingBasedOn] = useState<string | null | undefined>(undefined);
  const [editingTemplate, setEditingTemplate] = useState<PinnedMeetingTemplate | null>(null);
  const [draftConflictStale, setDraftConflictStale] = useState(false);

  const [savingDraft, setSavingDraft] = useState(false);
  const [reloadingDraft, setReloadingDraft] = useState(false);
  const [isSummarizing, setIsSummarizing] = useState(false);
  const [copyingVy, setCopyingVy] = useState(false);
  const [pendingVyRunId, setPendingVyRunId] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [publishing, setPublishing] = useState(false);

  const [draftFeedback, setDraftFeedback] = useState<{ tone: 'info' | 'warn' | 'danger'; text: string } | null>(null);
  const [vyFeedback, setVyFeedback] = useState<{ tone: 'info' | 'warn' | 'danger'; text: string } | null>(null);
  const [publishFeedback, setPublishFeedback] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);

  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const vyActingRef = useRef(false);
  const confirmingPublishRef = useRef(false);
  const actionSeqRef = useRef(0);
  const vyActionSeqRef = useRef(0);
  const publishAlertSeqRef = useRef(0);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);
  const decisionKeySeqRef = useRef(0);
  const isEditingDraftRef = useRef(isEditingDraft);
  isEditingDraftRef.current = isEditingDraft;
  const latestResultsRef = useRef(results);
  latestResultsRef.current = results;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;
  const onRefreshMeetingRef = useRef(onRefreshMeeting);
  onRefreshMeetingRef.current = onRefreshMeeting;
  const onAfterPublishRef = useRef(onAfterPublish);
  onAfterPublishRef.current = onAfterPublish;
  const onScopeRevokedRef = useRef(onScopeRevoked);
  onScopeRevokedRef.current = onScopeRevoked;
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  onMeetingNotFoundRef.current = onMeetingNotFound;

  function resetTransientState() {
    actionSeqRef.current += 1;
    vyActionSeqRef.current += 1;
    publishAlertSeqRef.current += 1;
    actingRef.current = false;
    vyActingRef.current = false;
    confirmingPublishRef.current = false;
    isEditingDraftRef.current = false;
    if (!mountedRef.current) return;
    setIsEditingDraft(false);
    setDraftSummaryText('');
    setDraftSectionValues((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    setDraftDecisionRows((prev) => (prev.length === 0 ? prev : []));
    setDraftReflowed(false);
    setEditingBasedOn(undefined);
    setEditingTemplate(null);
    setDraftConflictStale(false);
    setSavingDraft(false);
    setReloadingDraft(false);
    setIsSummarizing(false);
    setCopyingVy(false);
    setPendingVyRunId(null);
    setReviewing(false);
    setPublishing(false);
    setDraftFeedback(null);
    setVyFeedback(null);
    setPublishFeedback(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actingRef.current = false;
      vyActingRef.current = false;
      confirmingPublishRef.current = false;
      actionSeqRef.current += 1;
      vyActionSeqRef.current += 1;
      publishAlertSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    resetTransientState();
  }, [currentScope]);

  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      const stillValid =
        !epochChanged &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (bound === null || bound === userId);
      if (!stillValid) {
        resetTransientState();
      }
    });
  }, [serverUrl, orgSlug, userId, meetingId]);

  useEffect(() => {
    if (!aiEnabled) {
      // Bump vyActionSeqRef so any in-flight Vy summarize/copy (including awaiting refresh) drops its late result.
      vyActionSeqRef.current += 1;
      if (vyActingRef.current) {
        vyActingRef.current = false;
        actingRef.current = false;
      }
      setIsSummarizing(false);
      setCopyingVy(false);
      setPendingVyRunId(null);
      setVyFeedback(null);
    }
  }, [aiEnabled]);

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      (bound === null || bound === userId)
    );
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      isSameTenantSessionEpoch(startEpoch)
    );
  }

  function formatOutcomeError(outcome: {
    reason: MeetingActionFailureReason;
    retryAfterSeconds?: number | null;
  }): string {
    if (outcome.reason === 'summary-busy' && outcome.retryAfterSeconds) {
      return t('meetings.detail.vy.error.busyWait', { seconds: String(outcome.retryAfterSeconds) });
    }
    if (outcome.reason === 'rate-limited' && outcome.retryAfterSeconds) {
      return t('meetings.detail.error.rateLimitedWait', { seconds: String(outcome.retryAfterSeconds) });
    }
    return t(safeMeetingErrorKey(outcome.reason));
  }

  const summaryStatusQueryKey = useMemo(
    () => ['meetings', 'summary-status', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const canUseVyQuery = isRecorder && role !== 'viewer' && !isReadOnly && aiEnabled;

  const summaryStatusQuery = useQuery<
    MeetingSummaryStatus,
    Error & {
      reason?: MeetingActionFailureReason;
      retryAfterSeconds?: number | null;
      scope?: string;
      epoch?: number;
    }
  >({
    queryKey: summaryStatusQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
      const outcome = await loadMeetingSummaryStatus(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { meetingId, isRecorder, role, aiEnabled },
      );

      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          scope: activeScope,
          epoch: startEpoch,
        });
      }

      return outcome.value;
    },
    enabled: canUseVyQuery,
    refetchInterval: isSummarizing && canUseVyQuery ? SUMMARY_STATUS_POLL_MS : false,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const err = summaryStatusQuery.error;
    if (!err) {
      revokedErrRef.current = null;
      notFoundErrRef.current = null;
      return;
    }
    if (!mountedRef.current || scopeRef.current !== currentScope) {
      return;
    }
    const cur = session.state();
    const bound = session.boundUserId();
    const stillSameTenant =
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      (bound === null || bound === userId) &&
      (err.scope === undefined || err.scope === currentScope) &&
      (err.epoch === undefined || meetingsCache.epoch() === err.epoch);
    if (!stillSameTenant) {
      return;
    }
    if (err.reason === 'module-disabled' || err.reason === 'auth') {
      if (revokedErrRef.current !== err) {
        revokedErrRef.current = err;
        onScopeRevokedRef.current();
      }
    } else if (err.reason === 'not-found') {
      if (notFoundErrRef.current !== err) {
        notFoundErrRef.current = err;
        onMeetingNotFoundRef.current();
      }
    }
  }, [summaryStatusQuery.error, currentScope, serverUrl, orgSlug, userId]);

  const templateDefs = resolveMeetingTemplateSections(summaryTemplate, minutesTemplate);
  const activeTemplateInfo = resolveActiveMeetingTemplateLabel({
    summaryTemplate,
    minutesTemplate,
    translateBuiltIn: (code) => t(builtInSummaryTemplateLabelKey(code)),
  });
  const draft = results.draft;
  const draftSummary = draft?.summary.trim() ?? '';
  const draftDecisionsList = (draft?.decisions ?? []).map((d) => d.trim()).filter(Boolean);
  const hasDraft = Boolean(draft && (draftSummary.length > 0 || draftDecisionsList.length > 0));
  const hasManualDraft = Boolean(draft && !draft.tainted);
  const unreadTargets = collectUnreadDraftReviewTargets(results);
  const canPublish = canPublishMeetingDraft(results, { isRecorder, role });
  const canEdit = canEditMeetingDraft({
    isRecorder,
    role,
    isReadOnly: isReadOnly || !hasLiveResults,
    resultsRestricted: false,
    results,
  });
  const anyBusy = savingDraft || reloadingDraft || isSummarizing || copyingVy || reviewing || publishing;
  const actionsDisabled = isReadOnly || isDetailPending || !hasLiveResults;

  const livePublishGateRef = useRef({
    isEditingDraft,
    hasActiveActionItemEdit,
    needsReview: unreadTargets.needsReview,
    canPublish,
    actionsDisabled,
    isRecorder,
    role,
    isReadOnly,
  });
  livePublishGateRef.current = {
    isEditingDraft,
    hasActiveActionItemEdit,
    needsReview: unreadTargets.needsReview,
    canPublish,
    actionsDisabled,
    isRecorder,
    role,
    isReadOnly,
  };

  const activeEditorTemplate: PinnedMeetingTemplate =
    isEditingDraft && editingTemplate
      ? editingTemplate
      : { summaryTemplate, minutesTemplate };
  const editorTemplateDefs = resolveMeetingTemplateSections(
    activeEditorTemplate.summaryTemplate,
    activeEditorTemplate.minutesTemplate,
  );
  const hasLiveTemplateShift =
    isEditingDraft &&
    editingTemplate !== null &&
    !areMeetingTemplatesEqual(editingTemplate, { summaryTemplate, minutesTemplate });

  // Keep all hooks unconditionally called above any early return (Rules of Hooks).
  const parsedPreviewSections = useMemo(
    () =>
      draftSummary && templateDefs.length > 0
        ? resolveTemplateSectionsForDisplay(summaryTemplate, draftSummary, minutesTemplate, templateDefs)
        : null,
    [draftSummary, summaryTemplate, minutesTemplate, templateDefs],
  );

  useEffect(() => {
    if (!hasLiveTemplateShift) return;
    setDraftConflictStale(true);
    setDraftFeedback({
      tone: 'danger',
      text: t('meetings.detail.draft.error.templateMismatch'),
    });
  }, [hasLiveTemplateShift]);

  if (!isRecorder || role === 'viewer') {
    return null;
  }

  function makeDecisionRow(text: string): EditableDecisionRow {
    decisionKeySeqRef.current += 1;
    return { key: `dec-${decisionKeySeqRef.current}`, text };
  }

  function populateEditorFromDraft(
    sourceDraft: MeetingResults['draft'],
    templateOverride?: MeetingSummaryTemplate,
    copyOverride?: MinutesTemplateCopy | null,
  ) {
    const activeTemplate = templateOverride ?? summaryTemplate;
    const activeCopy = copyOverride !== undefined ? copyOverride : minutesTemplate;
    const activeDefs = resolveMeetingTemplateSections(activeTemplate, activeCopy);
    if (activeDefs.length === 0) {
      setDraftSummaryText(sourceDraft?.summary ?? '');
      setDraftSectionValues({});
      setDraftReflowed(false);
    } else {
      const built = buildSectionDraftValues(
        activeDefs,
        sourceDraft?.summary ?? '',
        activeTemplate,
        activeCopy,
      );
      setDraftSummaryText('');
      setDraftSectionValues(built.values);
      setDraftReflowed(built.reflowed);
    }
    setDraftDecisionRows((sourceDraft?.decisions ?? []).map((text) => makeDecisionRow(text)));
    setEditingBasedOn(sourceDraft === null ? null : sourceDraft.updatedAt);
    setEditingTemplate({ summaryTemplate: activeTemplate, minutesTemplate: activeCopy });
  }

  function handleStartEdit() {
    if (!canEdit || actingRef.current || anyBusy || actionsDisabled) return;
    populateEditorFromDraft(draft);
    setDraftConflictStale(false);
    setDraftFeedback(null);
    setPublishFeedback(null);
    isEditingDraftRef.current = true;
    livePublishGateRef.current = { ...livePublishGateRef.current, isEditingDraft: true };
    setIsEditingDraft(true);
  }

  function handleCancelEdit() {
    if (savingDraft || reloadingDraft) return;
    setIsEditingDraft(false);
    setEditingTemplate(null);
    setDraftConflictStale(false);
    setDraftFeedback(null);
  }

  function handleUpdateDecision(rowKey: string, value: string) {
    setDraftDecisionRows((prev) =>
      prev.map((row) => (row.key === rowKey ? { ...row, text: value } : row)),
    );
  }

  function handleRemoveDecision(rowKey: string) {
    setDraftDecisionRows((prev) => prev.filter((row) => row.key !== rowKey));
  }

  function handleAddDecision() {
    setDraftDecisionRows((prev) =>
      prev.length >= RESULT_DECISIONS_MAX ? prev : [...prev, makeDecisionRow('')],
    );
  }

  async function handleSaveDraft() {
    if (!mountedRef.current || actingRef.current || !canEdit || actionsDisabled || draftConflictStale) {
      return;
    }
    if (hasLiveTemplateShift) {
      setDraftConflictStale(true);
      setDraftFeedback({
        tone: 'danger',
        text: t('meetings.detail.draft.error.templateMismatch'),
      });
      return;
    }
    const decisionTexts = draftDecisionRows.map((row) => row.text);
    const built = buildSaveSummaryPayload({
      meetingId,
      template: activeEditorTemplate.summaryTemplate,
      copy: activeEditorTemplate.minutesTemplate,
      summaryText: draftSummaryText,
      sectionValues: draftSectionValues,
      decisions: decisionTexts,
      basedOn: editingBasedOn,
    });
    if (!built.ok) {
      setDraftFeedback({ tone: 'danger', text: draftValidationMessage(built.reason) });
      return;
    }

    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    const actionSeq = ++actionSeqRef.current;
    actingRef.current = true;
    setSavingDraft(true);
    setDraftFeedback(null);
    setPublishFeedback(null);

    try {
      const outcome = await saveMeetingDraftSummary(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          isRecorder,
          role,
          template: activeEditorTemplate.summaryTemplate,
          copy: activeEditorTemplate.minutesTemplate,
          summaryText: draftSummaryText,
          sectionValues: draftSectionValues,
          decisions: decisionTexts,
          basedOn: editingBasedOn,
        },
      );

      if (actionSeqRef.current !== actionSeq || !isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          onMeetingNotFoundRef.current();
          return;
        }
        if (outcome.reason === 'stale') {
          setDraftConflictStale(true);
          setDraftFeedback({ tone: 'danger', text: t('meetings.detail.draft.error.stale') });
          return;
        }
        if (outcome.reason === 'template-mismatch') {
          setDraftConflictStale(true);
          setDraftFeedback({
            tone: 'danger',
            text: t('meetings.detail.draft.error.templateMismatch'),
          });
          return;
        }
        setDraftFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }

      setDraftConflictStale(false);
      setIsEditingDraft(false);
      setEditingTemplate(null);
      setDraftFeedback({ tone: 'info', text: t('meetings.detail.draft.savedSuccess') });
      await onRefreshMeetingRef.current();
    } finally {
      if (actionSeqRef.current === actionSeq && scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setSavingDraft(false);
        }
      }
    }
  }

  async function handleReloadLatestDraft() {
    if (!mountedRef.current || actingRef.current || anyBusy || isReadOnly) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    const actionSeq = ++actionSeqRef.current;
    actingRef.current = true;
    setReloadingDraft(true);

    try {
      const fresh = await onRefreshMeetingRef.current();
      if (actionSeqRef.current !== actionSeq || !isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }
      if (!fresh) {
        setDraftFeedback({ tone: 'danger', text: t('meetings.detail.draft.reloadError') });
        return;
      }
      populateEditorFromDraft(fresh.results.draft, fresh.summaryTemplate, fresh.minutesTemplate);
      setDraftConflictStale(false);
      setDraftFeedback({ tone: 'info', text: t('meetings.detail.draft.reloadedNotice') });
    } finally {
      if (actionSeqRef.current === actionSeq && scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setReloadingDraft(false);
        }
      }
    }
  }

  async function copyRunIntoDraft(
    runId: string,
    activeScope: string,
    startEpoch: number,
    actionSeq: number,
    vySeq: number,
  ): Promise<void> {
    setCopyingVy(true);
    try {
      const copyOutcome = await copyMeetingVySummaryToDraft(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { meetingId, runId, isRecorder, role, aiEnabled },
      );

      if (
        actionSeqRef.current !== actionSeq ||
        vyActionSeqRef.current !== vySeq ||
        !isSameTenantEpoch(activeScope, startEpoch)
      ) {
        return;
      }

      if (!copyOutcome.ok) {
        if (copyOutcome.reason === 'module-disabled' || copyOutcome.reason === 'auth') {
          onScopeRevokedRef.current();
          return;
        }
        if (copyOutcome.reason === 'not-found') {
          onMeetingNotFoundRef.current();
          return;
        }
        if (copyOutcome.reason === 'draft-exists') {
          setPendingVyRunId(runId);
          setVyFeedback({ tone: 'warn', text: t('meetings.detail.vy.readyManualExists') });
          return;
        }
        if (
          copyOutcome.reason !== 'already-copied' &&
          copyOutcome.reason !== 'summary-result-unavailable' &&
          copyOutcome.reason !== 'summary-source-changed' &&
          copyOutcome.reason !== 'summary-template-changed'
        ) {
          setPendingVyRunId(runId);
        } else {
          setPendingVyRunId(null);
        }
        setVyFeedback({ tone: 'danger', text: formatOutcomeError(copyOutcome) });
        return;
      }

      setPendingVyRunId(null);
      setIsEditingDraft(false);
      setEditingTemplate(null);
      setDraftConflictStale(false);
      setDraftFeedback(null);
      setVyFeedback({ tone: 'info', text: t('meetings.detail.vy.copiedSuccess') });
      await onRefreshMeetingRef.current();
    } finally {
      if (
        mountedRef.current &&
        actionSeqRef.current === actionSeq &&
        vyActionSeqRef.current === vySeq &&
        scopeRef.current === activeScope
      ) {
        setCopyingVy(false);
      }
    }
  }

  async function handleSummarizeWithVy() {
    if (!mountedRef.current || actingRef.current || actionsDisabled || !aiEnabled) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    const actionSeq = ++actionSeqRef.current;
    const vySeq = ++vyActionSeqRef.current;
    actingRef.current = true;
    vyActingRef.current = true;
    setIsSummarizing(true);
    setVyFeedback(null);
    setPendingVyRunId(null);

    try {
      const outcome = await summarizeMeetingWithVy(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { meetingId, isRecorder, role, aiEnabled },
      );

      if (
        actionSeqRef.current !== actionSeq ||
        vyActionSeqRef.current !== vySeq ||
        !isSameTenantEpoch(activeScope, startEpoch)
      ) {
        return;
      }

      void qc.invalidateQueries({ queryKey: summaryStatusQueryKey, exact: true });

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          onMeetingNotFoundRef.current();
          return;
        }
        setVyFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }

      if (outcome.value.state === 'failed') {
        setVyFeedback({
          tone: 'danger',
          text: t(mapVySummaryErrorCode(outcome.value.errorCode)),
        });
        return;
      }

      onSummaryRunReady?.(outcome.value.runId);

      if (shouldAutoCopyVySummary(latestResultsRef.current, { isEditingDraft: isEditingDraftRef.current })) {
        await copyRunIntoDraft(outcome.value.runId, activeScope, startEpoch, actionSeq, vySeq);
      } else {
        setPendingVyRunId(outcome.value.runId);
        setVyFeedback({
          tone: 'info',
          text:
            latestResultsRef.current.draft && !latestResultsRef.current.draft.tainted
              ? t('meetings.detail.vy.readyManualExists')
              : t('meetings.detail.vy.readyToCopy'),
        });
      }
    } finally {
      if (
        actionSeqRef.current === actionSeq &&
        vyActionSeqRef.current === vySeq &&
        scopeRef.current === activeScope
      ) {
        vyActingRef.current = false;
        actingRef.current = false;
        if (mountedRef.current) {
          setIsSummarizing(false);
        }
      }
    }
  }

  async function handleCopyPendingVySummary() {
    if (
      !mountedRef.current ||
      actingRef.current ||
      actionsDisabled ||
      !aiEnabled ||
      !pendingVyRunId ||
      isEditingDraft
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    const actionSeq = ++actionSeqRef.current;
    const vySeq = ++vyActionSeqRef.current;
    actingRef.current = true;
    vyActingRef.current = true;
    setVyFeedback(null);
    try {
      await copyRunIntoDraft(pendingVyRunId, activeScope, startEpoch, actionSeq, vySeq);
    } finally {
      if (
        actionSeqRef.current === actionSeq &&
        vyActionSeqRef.current === vySeq &&
        scopeRef.current === activeScope
      ) {
        vyActingRef.current = false;
        actingRef.current = false;
      }
    }
  }

  async function handleConfirmReview() {
    if (!mountedRef.current || actingRef.current || actionsDisabled || !unreadTargets.needsReview) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    const actionSeq = ++actionSeqRef.current;
    actingRef.current = true;
    setReviewing(true);
    setPublishFeedback(null);

    try {
      const outcome = await reviewMeetingDraft(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          isRecorder,
          role,
          confirmed: true,
          ids: unreadTargets.unreadIds,
          ...(unreadTargets.transcriptUnreadKey ? { transcriptKey: unreadTargets.transcriptUnreadKey } : {}),
        },
      );

      if (actionSeqRef.current !== actionSeq || !isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          onMeetingNotFoundRef.current();
          return;
        }
        if (outcome.reason === 'stale-transcript-review') {
          await onAfterPublishRef.current();
          if (actionSeqRef.current !== actionSeq || !isSameTenantEpoch(activeScope, startEpoch)) return;
        }
        setPublishFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }

      setPublishFeedback({ tone: 'info', text: t('meetings.detail.review.success') });
      await onAfterPublishRef.current();
    } finally {
      if (actionSeqRef.current === actionSeq && scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setReviewing(false);
        }
      }
    }
  }

  async function handleExecutePublish(expectedScope?: string, expectedEpoch?: number) {
    const gate = livePublishGateRef.current;
    if (
      !mountedRef.current ||
      actingRef.current ||
      gate.actionsDisabled ||
      gate.isEditingDraft ||
      gate.hasActiveActionItemEdit ||
      gate.needsReview ||
      !gate.canPublish
    ) {
      return;
    }
    const startEpoch = expectedEpoch ?? meetingsCache.epoch();
    const activeScope = expectedScope ?? scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const actionSeq = ++actionSeqRef.current;
    actingRef.current = true;
    setPublishing(true);
    setPublishFeedback(null);

    try {
      const outcome = await publishMeetingMinutes(
        {
          client,
          isOffline: gate.isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { meetingId, isRecorder: gate.isRecorder, role: gate.role, confirmed: true },
      );

      if (actionSeqRef.current !== actionSeq || !isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          onMeetingNotFoundRef.current();
          return;
        }
        if (outcome.reason === 'draft-not-reviewed') {
          await onRefreshMeetingRef.current();
          if (actionSeqRef.current !== actionSeq || !isSameTenantEpoch(activeScope, startEpoch)) return;
        }
        setPublishFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }

      setIsEditingDraft(false);
      setEditingTemplate(null);
      setDraftConflictStale(false);
      setDraftFeedback(null);
      setPublishFeedback({ tone: 'info', text: t('meetings.detail.publish.success') });
      await onAfterPublishRef.current();
    } finally {
      if (actionSeqRef.current === actionSeq && scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setPublishing(false);
        }
      }
    }
  }

  function handleConfirmPublish() {
    const gate = livePublishGateRef.current;
    if (
      !mountedRef.current ||
      actingRef.current ||
      confirmingPublishRef.current ||
      gate.actionsDisabled ||
      gate.isEditingDraft ||
      gate.hasActiveActionItemEdit ||
      gate.needsReview ||
      !gate.canPublish
    ) {
      return;
    }
    const targetScope = scopeRef.current;
    const startEpoch = meetingsCache.epoch();
    const alertSeq = ++publishAlertSeqRef.current;
    confirmingPublishRef.current = true;
    let handled = false;
    const releaseConfirmGuard = () => {
      if (publishAlertSeqRef.current === alertSeq) {
        confirmingPublishRef.current = false;
      }
    };
    try {
      Alert.alert(
        t('meetings.detail.publish.confirmTitle'),
        visibility === 'org'
          ? t('meetings.detail.publish.confirmBodyOrg')
          : t('meetings.detail.publish.confirmBodyAttendees'),
        [
          {
            text: t('meetings.detail.publish.cancel'),
            style: 'cancel',
            onPress: () => {
              handled = true;
              releaseConfirmGuard();
            },
          },
          {
            text: t('meetings.detail.publish.confirmAction'),
            onPress: () => {
              if (handled) return;
              handled = true;
              const stillCurrentAlert = publishAlertSeqRef.current === alertSeq;
              releaseConfirmGuard();
              if (!stillCurrentAlert || !isSameTenantEpoch(targetScope, startEpoch)) {
                return;
              }
              void handleExecutePublish(targetScope, startEpoch);
            },
          },
        ],
        {
          cancelable: true,
          onDismiss: () => {
            releaseConfirmGuard();
          },
        },
      );
    } catch {
      releaseConfirmGuard();
    }
  }

  const summaryStatus = summaryStatusQuery.data ?? null;
  const summaryStatusErr = summaryStatusQuery.isError ? (summaryStatusQuery.error.reason ?? null) : null;

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <View style={styles.row}>
        <SectionHeading>{t('meetings.detail.draft.heading')}</SectionHeading>
        <View style={styles.actionsRow}>
          <Badge label={activeTemplateInfo.label} tone="info" />
          {hasDraft ? <Badge label={t('meetings.detail.draftBadge')} tone="warn" /> : null}
          {draft?.tainted ? <Badge label={t('meetings.detail.taintedBadge')} tone="warn" /> : null}
        </View>
      </View>

      {isReadOnly ? (
        <Banner tone="warn">
          <Body tone="warning">{t('meetings.detail.draft.offlineNote')}</Body>
        </Banner>
      ) : isDetailPending ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <ActivityIndicator accessibilityLabel={t('meetings.detail.draft.syncing')} />
          <Body tone="muted">{t('meetings.detail.draft.syncing')}</Body>
        </View>
      ) : null}

      {hasDraft ? <Body tone="muted">{t('meetings.detail.draft.expiryNote')}</Body> : null}

      {draft?.tainted && !isEditingDraft ? (
        <Banner tone="warn">
          <Body tone="warning">{t('meetings.detail.taintedNotice')}</Body>
        </Banner>
      ) : null}

      {isEditingDraft ? (
        <View style={{ gap: 10 }}>
          {editorTemplateDefs.length === 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('meetings.detail.draft.summaryLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('meetings.detail.draft.summaryLabel')}
                value={draftSummaryText}
                onChangeText={setDraftSummaryText}
                multiline
                numberOfLines={5}
                maxLength={RESULT_SUMMARY_MAX}
                placeholder={t('meetings.detail.draft.summaryPlaceholder')}
                placeholderTextColor={palette.muted}
                textAlignVertical="top"
                editable={!savingDraft && !reloadingDraft && !draftConflictStale && !isReadOnly}
                style={[
                  styles.input,
                  {
                    minHeight: 120,
                    borderColor: palette.border,
                    color: palette.text,
                    backgroundColor: palette.background,
                  },
                ]}
              />
            </View>
          ) : (
            <View style={{ gap: 10 }}>
              {draftReflowed ? (
                <Banner tone="warn">
                  <Body tone="warning">
                    {t('meetings.detail.draft.reflowNotice', { max: String(SECTION_TEXT_MAX) })}
                  </Body>
                </Banner>
              ) : null}
              {editorTemplateDefs.map((def) => (
                <View key={def.key} style={{ gap: 6 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {def.title}
                  </Text>
                  <TextInput
                    accessibilityLabel={def.title}
                    value={draftSectionValues[def.key] ?? ''}
                    onChangeText={(next) =>
                      setDraftSectionValues((prev) => ({ ...prev, [def.key]: next }))
                    }
                    multiline
                    numberOfLines={3}
                    maxLength={SECTION_TEXT_MAX}
                    placeholder={t('meetings.detail.draft.sectionPlaceholder', { title: def.title })}
                    placeholderTextColor={palette.muted}
                    textAlignVertical="top"
                    editable={!savingDraft && !reloadingDraft && !draftConflictStale && !isReadOnly}
                    style={[
                      styles.input,
                      {
                        minHeight: 88,
                        borderColor: palette.border,
                        color: palette.text,
                        backgroundColor: palette.background,
                      },
                    ]}
                  />
                </View>
              ))}
            </View>
          )}

          <View style={{ gap: 8 }}>
            <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
              {t('meetings.detail.draft.decisionsLabel')}
            </Text>
            {draftDecisionRows.map((row, idx) => (
              <View
                key={row.key}
                style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}
              >
                <TextInput
                  accessibilityLabel={t('meetings.detail.draft.decisionA11y', {
                    index: String(idx + 1),
                  })}
                  value={row.text}
                  onChangeText={(next) => handleUpdateDecision(row.key, next)}
                  maxLength={RESULT_DECISION_MAX}
                  placeholder={t('meetings.detail.draft.decisionPlaceholder', {
                    index: String(idx + 1),
                  })}
                  placeholderTextColor={palette.muted}
                  editable={!savingDraft && !reloadingDraft && !draftConflictStale && !isReadOnly}
                  style={[
                    styles.input,
                    {
                      flex: 1,
                      borderColor: palette.border,
                      color: palette.text,
                      backgroundColor: palette.background,
                    },
                  ]}
                />
                <SecondaryButton
                  label={t('meetings.detail.draft.removeDecisionButton')}
                  accessibilityLabel={t('meetings.detail.draft.removeDecisionA11y', {
                    index: String(idx + 1),
                  })}
                  disabled={savingDraft || reloadingDraft || draftConflictStale || isReadOnly}
                  onPress={() => handleRemoveDecision(row.key)}
                />
              </View>
            ))}

            <SecondaryButton
              label={t('meetings.detail.draft.addDecisionButton')}
              disabled={
                savingDraft ||
                reloadingDraft ||
                draftConflictStale ||
                isReadOnly ||
                draftDecisionRows.length >= RESULT_DECISIONS_MAX
              }
              onPress={handleAddDecision}
            />

            {draftDecisionRows.length >= RESULT_DECISIONS_MAX ? (
              <Body tone="muted">
                {t('meetings.detail.draft.decisionsLimit', { max: String(RESULT_DECISIONS_MAX) })}
              </Body>
            ) : null}
          </View>

          {draftFeedback ? (
            <Banner tone={draftFeedback.tone}>
              <Body
                tone={
                  draftFeedback.tone === 'danger'
                    ? 'danger'
                    : draftFeedback.tone === 'warn'
                      ? 'warning'
                      : 'normal'
                }
              >
                {draftFeedback.text}
              </Body>
            </Banner>
          ) : null}

          <View style={styles.actionsRow}>
            {draftConflictStale ? (
              <PrimaryButton
                label={
                  reloadingDraft
                    ? t('meetings.detail.draft.reloading')
                    : t('meetings.detail.draft.reloadButton')
                }
                busy={reloadingDraft}
                disabled={anyBusy || isReadOnly}
                onPress={() => void handleReloadLatestDraft()}
              />
            ) : (
              <PrimaryButton
                label={
                  savingDraft
                    ? t('meetings.detail.draft.saving')
                    : t('meetings.detail.draft.saveButton')
                }
                busy={savingDraft}
                disabled={anyBusy || actionsDisabled}
                onPress={() => void handleSaveDraft()}
              />
            )}
            <SecondaryButton
              label={t('meetings.detail.draft.cancelButton')}
              disabled={savingDraft || reloadingDraft}
              onPress={handleCancelEdit}
            />
          </View>
        </View>
      ) : (
        <View style={{ gap: 10 }}>
          {hasDraft ? (
            <View style={{ gap: 8 }}>
              {parsedPreviewSections ? (
                parsedPreviewSections.map((section) => (
                  <View key={section.key} style={{ gap: 4 }}>
                    <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                      {section.title}
                    </Text>
                    <Body>{section.text}</Body>
                  </View>
                ))
              ) : draftSummary ? (
                <View style={{ gap: 4 }}>
                  <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                    {t('meetings.detail.summaryTitle')}
                  </Text>
                  <Body>{draftSummary}</Body>
                </View>
              ) : null}

              {draftDecisionsList.length > 0 ? (
                <View style={{ gap: 6 }}>
                  <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                    {t('meetings.detail.decisionsTitle')}
                  </Text>
                  {draftDecisionsList.map((decision, idx) => (
                    <Body key={`draft-decision-${idx}`}>{`- ${decision}`}</Body>
                  ))}
                </View>
              ) : null}
            </View>
          ) : (
            <Body tone="muted">{t('meetings.detail.draft.emptyHint')}</Body>
          )}

          {draftFeedback ? (
            <Banner tone={draftFeedback.tone}>
              <Body
                tone={
                  draftFeedback.tone === 'danger'
                    ? 'danger'
                    : draftFeedback.tone === 'warn'
                      ? 'warning'
                      : 'normal'
                }
              >
                {draftFeedback.text}
              </Body>
            </Banner>
          ) : null}

          <SecondaryButton
            label={
              hasDraft
                ? t('meetings.detail.draft.editButton')
                : t('meetings.detail.draft.writeButton')
            }
            disabled={!canEdit || anyBusy || actionsDisabled}
            onPress={handleStartEdit}
          />
        </View>
      )}

      <View style={[styles.divider, { backgroundColor: palette.border }]} />

      <View style={{ gap: 8 }}>
        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
          {t('meetings.detail.vy.heading')}
        </Text>

        {!aiEnabled ? (
          <Banner tone="info">
            <Body tone="muted">{t('meetings.detail.vy.aiOff')}</Body>
          </Banner>
        ) : isReadOnly ? (
          <Body tone="muted">{t('meetings.detail.draft.offlineNote')}</Body>
        ) : summaryStatusQuery.isPending ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <ActivityIndicator accessibilityLabel={t('meetings.detail.vy.checking')} />
            <Body tone="muted">{t('meetings.detail.vy.checking')}</Body>
          </View>
        ) : summaryStatusQuery.isError ? (
          <View style={{ gap: 8 }}>
            <Banner tone="danger">
              <Body tone="danger">
                {summaryStatusErr === 'rate-limited' && summaryStatusQuery.error.retryAfterSeconds
                  ? t('meetings.detail.error.rateLimitedWait', {
                      seconds: String(summaryStatusQuery.error.retryAfterSeconds),
                    })
                  : summaryStatusErr
                    ? t(safeMeetingErrorKey(summaryStatusErr))
                    : t('meetings.detail.vy.codes.default')}
              </Body>
            </Banner>
            <SecondaryButton
              label={t('meetings.prep.retry')}
              onPress={() => void summaryStatusQuery.refetch()}
            />
          </View>
        ) : summaryStatus && !summaryStatus.enabled ? (
          <Banner tone="info">
            <Body tone="muted">{t(mapVySummaryStatusReasonKey(summaryStatus.reason))}</Body>
          </Banner>
        ) : (
          <View style={{ gap: 8 }}>
            <Body tone="muted">{t('meetings.detail.vy.desc')}</Body>
            {!hasTranscript ? (
              <Body tone="muted">{t('meetings.detail.vy.noTranscriptHint')}</Body>
            ) : null}
            {hasManualDraft ? (
              <Body tone="muted">{t('meetings.detail.vy.manualDraftHint')}</Body>
            ) : null}
            {isSummarizing ? (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <ActivityIndicator accessibilityLabel={t('meetings.detail.vy.running')} />
                <Body tone="muted">{t('meetings.detail.vy.running')}</Body>
              </View>
            ) : null}
            {pendingVyRunId ? (
              <View style={{ gap: 6 }}>
                {isEditingDraft ? (
                  <Body tone="warning">{t('meetings.detail.vy.finishEditBeforeCopy')}</Body>
                ) : null}
                <SecondaryButton
                  label={
                    copyingVy
                      ? t('meetings.detail.vy.copying')
                      : t('meetings.detail.vy.copyButton')
                  }
                  busy={copyingVy}
                  disabled={anyBusy || actionsDisabled || isEditingDraft}
                  onPress={() => void handleCopyPendingVySummary()}
                />
              </View>
            ) : null}
            <SecondaryButton
              label={
                hasDraft
                  ? t('meetings.detail.vy.regenerateButton')
                  : t('meetings.detail.vy.startButton')
              }
              busy={isSummarizing}
              disabled={anyBusy || actionsDisabled}
              onPress={() => void handleSummarizeWithVy()}
            />
          </View>
        )}

        {vyFeedback ? (
          <Banner tone={vyFeedback.tone}>
            <Body
              tone={
                vyFeedback.tone === 'danger'
                  ? 'danger'
                  : vyFeedback.tone === 'warn'
                    ? 'warning'
                    : 'normal'
              }
            >
              {vyFeedback.text}
            </Body>
          </Banner>
        ) : null}
      </View>

      {unreadTargets.needsReview ? (
        <>
          <View style={[styles.divider, { backgroundColor: palette.border }]} />
          <View style={{ gap: 8 }}>
            {unreadTargets.unreadIds.length > 0 ? (
              <Banner tone="warn">
                <Body tone="warning">{t('meetings.detail.review.promptItems')}</Body>
              </Banner>
            ) : null}
            {unreadTargets.unreadTranscriptCount > 0 ? (
              <Banner tone="warn">
                <Body tone="warning">
                  {t('meetings.detail.review.promptTranscript', {
                    count: String(unreadTargets.unreadTranscriptCount),
                  })}
                </Body>
              </Banner>
            ) : null}
            <SecondaryButton
              label={
                reviewing
                  ? t('meetings.detail.review.confirming')
                  : t('meetings.detail.review.button')
              }
              busy={reviewing}
              disabled={anyBusy || actionsDisabled}
              onPress={() => void handleConfirmReview()}
            />
          </View>
        </>
      ) : null}

      {canPublish ? (
        <>
          <View style={[styles.divider, { backgroundColor: palette.border }]} />
          <View style={{ gap: 8 }}>
            <Body tone="muted">{t('meetings.detail.publish.note')}</Body>
            {isEditingDraft ? (
              <Body tone="warning">{t('meetings.detail.draft.unsavedPublishHint')}</Body>
            ) : null}
            {hasActiveActionItemEdit ? (
              <Body tone="warning">{t('meetings.detail.actionItem.editPendingBulkGuard')}</Body>
            ) : null}
              <PrimaryButton
                label={
                  publishing
                    ? t('meetings.detail.publish.publishing')
                    : t('meetings.detail.publish.button')
                }
                accessibilityLabel={t('meetings.detail.publish.a11y')}
                busy={publishing}
                disabled={
                  anyBusy ||
                  actionsDisabled ||
                  isEditingDraft ||
                  hasActiveActionItemEdit ||
                  unreadTargets.needsReview
                }
                onPress={handleConfirmPublish}
              />
          </View>
        </>
      ) : null}

      {publishFeedback ? (
        <Banner tone={publishFeedback.tone}>
          <Body tone={publishFeedback.tone === 'danger' ? 'danger' : 'normal'}>
            {publishFeedback.text}
          </Body>
        </Banner>
      ) : null}
    </View>
  );
}

function resolveTemplateSectionsForDisplay(
  template: MeetingSummaryTemplate,
  summary: string,
  copy: MinutesTemplateCopy | null,
  defs: readonly { key: string; title: string }[],
): Array<{ key: string; title: string; text: string }> | null {
  const built = buildSectionDraftValues(defs, summary, template, copy);
  if (built.reflowed) {
    return null;
  }
  const out: Array<{ key: string; title: string; text: string }> = [];
  for (const def of defs) {
    const text = (built.values[def.key] ?? '').trim();
    if (text.length > 0) {
      out.push({ key: def.key, title: def.title, text });
    }
  }
  return out.length > 0 ? out : null;
}
