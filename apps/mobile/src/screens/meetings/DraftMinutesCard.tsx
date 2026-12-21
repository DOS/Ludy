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
  clearRevokedMeetingsQueries,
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
const BIND_WAIT_INTERVAL_MS = 250;
const BIND_WAIT_ATTEMPTS = 40;

/** Fail-closed binding: session must be bound to the exact non-empty userId (#11071). */
export function isStrictlyBoundUser(bound: unknown, userId: unknown): boolean {
  return (
    typeof userId === 'string' &&
    userId.trim().length > 0 &&
    typeof bound === 'string' &&
    bound === userId
  );
}

/** Clamps a retry-after wait value to a finite positive whole number of seconds, else null (#11071). */
export function safeRetryAfterSeconds(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return Math.max(1, Math.ceil(value));
}

function isWhitespaceControl(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x85 ||
    code === 0x2028 ||
    code === 0x2029
  );
}

function isStrippedInvisibleOrControl(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x00ad ||
    code === 0x034f ||
    (code >= 0x0600 && code <= 0x0605) ||
    code === 0x061c ||
    code === 0x06dd ||
    code === 0x070f ||
    code === 0x0890 ||
    code === 0x0891 ||
    code === 0x08e2 ||
    code === 0x115f ||
    code === 0x1160 ||
    (code >= 0x180b && code <= 0x180e) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x2800 ||
    code === 0x3164 ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb)
  );
}

function isStrippedSurrogatePair(high: number, low: number): boolean {
  if (high === 0xdb40) {
    return (low >= 0xdc00 && low <= 0xdc7f) || (low >= 0xdd00 && low <= 0xddef);
  }
  if (high === 0xd834) {
    return low >= 0xdd73 && low <= 0xdd7a;
  }
  if (high === 0xd804) {
    return low === 0xdcbd || low === 0xdccd;
  }
  return high === 0xd82f && low >= 0xdca0 && low <= 0xdca3;
}

/**
 * Strips C0/C1 controls, bidi/invisible/format chars, Unicode tags, and lone UTF-16 surrogates
 * using a Hermes-safe UTF-16 code-unit loop (no regex lookbehinds or ES2018 \p{...} escapes),
 * folds line breaks/whitespace into single spaces, and NFC-normalizes Vietnamese diacritics (#11071).
 */
export function sanitizeDisplayLine(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          if (!isStrippedSurrogatePair(code, next)) {
            out += raw.slice(i, i + 2);
          }
          i += 1;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    if (isWhitespaceControl(code)) {
      out += ' ';
      continue;
    }
    if (isStrippedInvisibleOrControl(code)) {
      continue;
    }
    out += raw.charAt(i);
  }
  return out.normalize('NFC').replace(/\s+/g, ' ').trim();
}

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
  const [scopeRevoked, setScopeRevoked] = useState(false);
  // Re-render trigger once session.bindUser settles (bindUser does not notify subscribers) or
  // when session.subscribe detects a user-binding validity transition (#11071).
  const [, setBindingTick] = useState(0);

  const currentScope = `${serverUrl}\0${orgSlug}\0${userId ?? ''}\0${meetingId}`;
  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const vyActingRef = useRef(false);
  const confirmingPublishRef = useRef(false);
  const retryingStatusRef = useRef(false);
  const scopeRevokedRef = useRef(false);
  const actionSeqRef = useRef(0);
  const vyActionSeqRef = useRef(0);
  const publishAlertSeqRef = useRef(0);
  const retryStatusSeqRef = useRef(0);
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
    retryStatusSeqRef.current += 1;
    actingRef.current = false;
    vyActingRef.current = false;
    confirmingPublishRef.current = false;
    retryingStatusRef.current = false;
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

  function handleRevokedScope() {
    if (scopeRevokedRef.current) return;
    scopeRevokedRef.current = true;
    if (mountedRef.current) {
      setScopeRevoked(true);
    }
    try {
      void Promise.resolve(
        meetingsCache.clearScope({ serverUrl, orgSlug, userId }),
      ).catch(() => undefined);
    } catch {
      // A cache purge failure must never block revocation teardown.
    }
    try {
      clearRevokedMeetingsQueries(qc, { serverUrl, orgSlug });
    } catch {
      // A query purge failure must never block revocation teardown.
    }
    resetTransientState();
    onScopeRevokedRef.current();
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actingRef.current = false;
      vyActingRef.current = false;
      confirmingPublishRef.current = false;
      retryingStatusRef.current = false;
      actionSeqRef.current += 1;
      vyActionSeqRef.current += 1;
      publishAlertSeqRef.current += 1;
      retryStatusSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    scopeRevokedRef.current = false;
    setScopeRevoked(false);
    resetTransientState();
  }, [currentScope]);

  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    let wasBound = isStrictlyBoundUser(session.boundUserId(), userId);
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      const nowBound = isStrictlyBoundUser(bound, userId);
      const stillValid =
        !epochChanged &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        nowBound;
      if (!stillValid) {
        resetTransientState();
      }
      if (mountedRef.current && nowBound !== wasBound) {
        setBindingTick((n) => n + 1);
      }
      wasBound = nowBound;
    });
  }, [serverUrl, orgSlug, userId, meetingId]);

  useEffect(() => {
    if (!aiEnabled) {
      // Bump vyActionSeqRef so any in-flight Vy summarize/copy (including awaiting refresh) drops its late result.
      vyActionSeqRef.current += 1;
      retryStatusSeqRef.current += 1;
      retryingStatusRef.current = false;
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
      isStrictlyBoundUser(bound, userId)
    );
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      isSameTenantSessionEpoch(startEpoch)
    );
  }

  // Late 401/403/5xx replies from an earlier org, user, meeting or session epoch must never sign out
  // or step up whoever is active now (#11071).
  function fencedKernelError(
    activeScope: string,
    startEpoch: number,
    options?: { signal?: AbortSignal; actionSeq?: number; vySeq?: number },
  ) {
    return (err: unknown) => {
      if (options?.signal?.aborted) return;
      if (options?.actionSeq !== undefined && actionSeqRef.current !== options.actionSeq) return;
      if (options?.vySeq !== undefined && vyActionSeqRef.current !== options.vySeq) return;
      if (!mountedRef.current || scopeRef.current !== activeScope) return;
      if (!isSameTenantSessionEpoch(startEpoch)) return;
      void session.reportKernelError(err);
    };
  }

  function formatOutcomeError(outcome: {
    reason: MeetingActionFailureReason;
    retryAfterSeconds?: number | null;
  }): string {
    const wait = safeRetryAfterSeconds(outcome.retryAfterSeconds);
    if (outcome.reason === 'summary-busy' && wait !== null) {
      return t('meetings.detail.vy.error.busyWait', { seconds: String(wait) });
    }
    if (outcome.reason === 'rate-limited' && wait !== null) {
      return t('meetings.detail.error.rateLimitedWait', { seconds: String(wait) });
    }
    return t(safeMeetingErrorKey(outcome.reason));
  }

  const userBound = isStrictlyBoundUser(session.boundUserId(), userId);
  const awaitingBind =
    !scopeRevoked &&
    isRecorder &&
    role !== 'viewer' &&
    !isReadOnly &&
    aiEnabled &&
    typeof userId === 'string' &&
    userId.trim().length > 0 &&
    !userBound;

  useEffect(() => {
    if (!awaitingBind) return;
    const activeScope = currentScope;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const check = () => {
      timer = null;
      if (!mountedRef.current || scopeRef.current !== activeScope) return;
      if (isStrictlyBoundUser(session.boundUserId(), userId)) {
        setBindingTick((n) => n + 1);
        return;
      }
      attempts += 1;
      if (attempts < BIND_WAIT_ATTEMPTS) {
        timer = setTimeout(check, BIND_WAIT_INTERVAL_MS);
      }
    };
    timer = setTimeout(check, 0);
    return () => {
      if (timer !== null) clearTimeout(timer);
    };
  }, [awaitingBind, userId, currentScope]);

  const summaryStatusQueryKey = useMemo(
    () => ['meetings', 'summary-status', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const canUseVyQuery =
    !scopeRevoked && isRecorder && role !== 'viewer' && !isReadOnly && aiEnabled && userBound;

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
      const activeScope = currentScope;
      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await loadMeetingSummaryStatus(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: fencedKernelError(activeScope, startEpoch, { signal }),
        },
        { meetingId, isRecorder, role, aiEnabled },
      );

      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: safeRetryAfterSeconds(outcome.retryAfterSeconds),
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
      isStrictlyBoundUser(bound, userId) &&
      (err.scope === undefined || err.scope === currentScope) &&
      (err.epoch === undefined || meetingsCache.epoch() === err.epoch);
    if (!stillSameTenant) {
      return;
    }
    if (err.reason === 'module-disabled' || err.reason === 'auth') {
      if (revokedErrRef.current !== err) {
        revokedErrRef.current = err;
        handleRevokedScope();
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
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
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
          onKernelError: fencedKernelError(activeScope, startEpoch, { actionSeq }),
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
          handleRevokedScope();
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
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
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
          onKernelError: fencedKernelError(activeScope, startEpoch, { actionSeq, vySeq }),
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
          handleRevokedScope();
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
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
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
          onKernelError: fencedKernelError(activeScope, startEpoch, { actionSeq, vySeq }),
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

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          handleRevokedScope();
          return;
        }
        if (outcome.reason === 'not-found') {
          onMeetingNotFoundRef.current();
          return;
        }
        void qc.invalidateQueries({ queryKey: summaryStatusQueryKey, exact: true });
        setVyFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }

      void qc.invalidateQueries({ queryKey: summaryStatusQueryKey, exact: true });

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
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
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
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const actionSeq = ++actionSeqRef.current;
    actingRef.current = true;
    setReviewing(true);
    setPublishFeedback(null);

    try {
      const outcome = await reviewMeetingDraft(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: fencedKernelError(activeScope, startEpoch, { actionSeq }),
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
          handleRevokedScope();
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
          onKernelError: fencedKernelError(activeScope, startEpoch, { actionSeq }),
        },
        { meetingId, isRecorder: gate.isRecorder, role: gate.role, confirmed: true },
      );

      if (actionSeqRef.current !== actionSeq || !isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          handleRevokedScope();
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
    if (!isSameTenantEpoch(targetScope, startEpoch)) {
      return;
    }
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

  function handleRetrySummaryStatus() {
    if (
      !mountedRef.current ||
      retryingStatusRef.current ||
      summaryStatusQuery.isFetching ||
      anyBusy ||
      actionsDisabled ||
      actingRef.current ||
      !canUseVyQuery
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const seq = ++retryStatusSeqRef.current;
    retryingStatusRef.current = true;
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(summaryStatusQuery.refetch());
    } catch {
      if (retryStatusSeqRef.current === seq && scopeRef.current === activeScope) {
        retryingStatusRef.current = false;
      }
      return;
    }
    void pending
      .catch(() => undefined)
      .finally(() => {
        if (retryStatusSeqRef.current === seq && scopeRef.current === activeScope) {
          retryingStatusRef.current = false;
        }
      });
  }

  const summaryStatus = summaryStatusQuery.data ?? null;
  const isStaleStatusError =
    summaryStatusQuery.isError &&
    summaryStatusQuery.error.message === 'stale-session' &&
    summaryStatusQuery.error.reason === undefined;
  const showSummaryStatusError = summaryStatusQuery.isError && !isStaleStatusError;
  const summaryStatusErr = showSummaryStatusError ? (summaryStatusQuery.error.reason ?? null) : null;
  const summaryStatusRetryAfter =
    summaryStatusErr === 'rate-limited'
      ? safeRetryAfterSeconds(summaryStatusQuery.error?.retryAfterSeconds)
      : null;
  const isFetchingSummaryStatus = Boolean(summaryStatusQuery.isFetching);
  const safeTemplateLabel =
    sanitizeDisplayLine(activeTemplateInfo.label) || t(builtInSummaryTemplateLabelKey('general'));

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <View style={styles.row}>
        <SectionHeading>{t('meetings.detail.draft.heading')}</SectionHeading>
        <View style={styles.actionsRow}>
          <Badge label={safeTemplateLabel} tone="info" />
          {hasDraft ? <Badge label={t('meetings.detail.draftBadge')} tone="warn" /> : null}
          {draft?.tainted ? <Badge label={t('meetings.detail.taintedBadge')} tone="warn" /> : null}
        </View>
      </View>

      {isReadOnly ? (
        <View accessibilityLiveRegion="polite">
          <Banner tone="warn">
            <Body tone="warning">{t('meetings.detail.draft.offlineNote')}</Body>
          </Banner>
        </View>
      ) : isDetailPending ? (
        <View
          accessible
          accessibilityLiveRegion="polite"
          accessibilityState={{ busy: true }}
          style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}
        >
          <ActivityIndicator accessibilityLabel={t('meetings.detail.draft.syncing')} />
          <Body tone="muted">{t('meetings.detail.draft.syncing')}</Body>
        </View>
      ) : null}

      {hasDraft ? <Body tone="muted">{t('meetings.detail.draft.expiryNote')}</Body> : null}

      {draft?.tainted && !isEditingDraft ? (
        <View accessibilityLiveRegion="polite">
          <Banner tone="warn">
            <Body tone="warning">{t('meetings.detail.taintedNotice')}</Body>
          </Banner>
        </View>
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
                <View accessibilityLiveRegion="polite">
                  <Banner tone="warn">
                    <Body tone="warning">
                      {t('meetings.detail.draft.reflowNotice', { max: String(SECTION_TEXT_MAX) })}
                    </Body>
                  </Banner>
                </View>
              ) : null}
              {editorTemplateDefs.map((def) => {
                const safeTitle =
                  sanitizeDisplayLine(def.title) ||
                  sanitizeDisplayLine(def.key) ||
                  t('meetings.detail.summaryTitle');
                return (
                  <View key={def.key} style={{ gap: 6 }}>
                    <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                      {safeTitle}
                    </Text>
                    <TextInput
                      accessibilityLabel={safeTitle}
                      value={draftSectionValues[def.key] ?? ''}
                      onChangeText={(next) =>
                        setDraftSectionValues((prev) => ({ ...prev, [def.key]: next }))
                      }
                      multiline
                      numberOfLines={3}
                      maxLength={SECTION_TEXT_MAX}
                      placeholder={t('meetings.detail.draft.sectionPlaceholder', { title: safeTitle })}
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
                );
              })}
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
            <View
              accessibilityRole={draftFeedback.tone === 'danger' ? 'alert' : undefined}
              accessibilityLiveRegion="polite"
            >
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
            </View>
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
                parsedPreviewSections.map((section) => {
                  const safeTitle =
                    sanitizeDisplayLine(section.title) ||
                    sanitizeDisplayLine(section.key) ||
                    t('meetings.detail.summaryTitle');
                  return (
                    <View key={section.key} style={{ gap: 4 }}>
                      <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                        {safeTitle}
                      </Text>
                      <Body>{section.text}</Body>
                    </View>
                  );
                })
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
            <View
              accessibilityRole={draftFeedback.tone === 'danger' ? 'alert' : undefined}
              accessibilityLiveRegion="polite"
            >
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
            </View>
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
          <View accessibilityLiveRegion="polite">
            <Banner tone="info">
              <Body tone="muted">{t('meetings.detail.vy.aiOff')}</Body>
            </Banner>
          </View>
        ) : isReadOnly ? (
          <Body tone="muted">{t('meetings.detail.draft.offlineNote')}</Body>
        ) : summaryStatusQuery.isPending ? (
          <View
            accessible
            accessibilityLiveRegion="polite"
            accessibilityState={{ busy: true }}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}
          >
            <ActivityIndicator accessibilityLabel={t('meetings.detail.vy.checking')} />
            <Body tone="muted">{t('meetings.detail.vy.checking')}</Body>
          </View>
        ) : showSummaryStatusError ? (
          <View style={{ gap: 8 }}>
            <View accessibilityRole="alert" accessibilityLiveRegion="polite">
              <Banner tone="danger">
                <Body tone="danger">
                  {summaryStatusRetryAfter !== null
                    ? t('meetings.detail.error.rateLimitedWait', {
                        seconds: String(summaryStatusRetryAfter),
                      })
                    : summaryStatusErr
                      ? t(safeMeetingErrorKey(summaryStatusErr))
                      : t('meetings.detail.vy.codes.default')}
                </Body>
              </Banner>
            </View>
            <SecondaryButton
              label={t('meetings.prep.retry')}
              busy={isFetchingSummaryStatus}
              disabled={isFetchingSummaryStatus || anyBusy || actionsDisabled || !canUseVyQuery}
              onPress={handleRetrySummaryStatus}
            />
          </View>
        ) : summaryStatus && !summaryStatus.enabled ? (
          <View accessibilityLiveRegion="polite">
            <Banner tone="info">
              <Body tone="muted">{t(mapVySummaryStatusReasonKey(summaryStatus.reason))}</Body>
            </Banner>
          </View>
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
              <View
                accessible
                accessibilityLiveRegion="polite"
                accessibilityState={{ busy: true }}
                style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}
              >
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
          <View
            accessibilityRole={vyFeedback.tone === 'danger' ? 'alert' : undefined}
            accessibilityLiveRegion="polite"
          >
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
          </View>
        ) : null}
      </View>

      {unreadTargets.needsReview ? (
        <>
          <View style={[styles.divider, { backgroundColor: palette.border }]} />
          <View style={{ gap: 8 }}>
            {unreadTargets.unreadIds.length > 0 ? (
              <View accessibilityLiveRegion="polite">
                <Banner tone="warn">
                  <Body tone="warning">{t('meetings.detail.review.promptItems')}</Body>
                </Banner>
              </View>
            ) : null}
            {unreadTargets.unreadTranscriptCount > 0 ? (
              <View accessibilityLiveRegion="polite">
                <Banner tone="warn">
                  <Body tone="warning">
                    {t('meetings.detail.review.promptTranscript', {
                      count: String(unreadTargets.unreadTranscriptCount),
                    })}
                  </Body>
                </Banner>
              </View>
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
        <View
          accessibilityRole={publishFeedback.tone === 'danger' ? 'alert' : undefined}
          accessibilityLiveRegion="polite"
        >
          <Banner tone={publishFeedback.tone}>
            <Body tone={publishFeedback.tone === 'danger' ? 'danger' : 'normal'}>
              {publishFeedback.text}
            </Body>
          </Banner>
        </View>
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
