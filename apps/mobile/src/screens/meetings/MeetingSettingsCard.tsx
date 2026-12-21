// SPDX-License-Identifier: AGPL-3.0-only
// Mobile meeting settings card: post-recording minutes template switcher, visibility and readers access control, and safe recorder-only meeting delete (issue #9593, Refs #4889).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, Text, View } from 'react-native';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  DangerButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  addMeetingReader,
  deleteMeeting,
  loadMeetingOrgTemplates,
  removeMeetingReader,
  setMeetingSummaryTemplate,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  BUILT_IN_SUMMARY_TEMPLATES,
  buildMeetingReaderEntries,
  builtInSummaryTemplateLabelKey,
  canDeleteMeeting,
  canManageMeetingReaders,
  canSwitchMeetingTemplate,
  isBuiltInTemplateActive,
  listAddableReaderCandidates,
  resolveActiveMeetingTemplateLabel,
  resolveMeetingVisibilityMode,
  safeMeetingErrorKey,
  type BuiltInSummaryTemplate,
  type MeetingReaderEntry,
  type MeetingSummaryTemplate,
  type MeetingVisibility,
  type MinutesTemplateCopy,
  type MinutesTemplateView,
  type OrgMemberSummary,
} from './model.ts';

export const MAX_SETTINGS_TITLE_LENGTH = 200;
export const MAX_SETTINGS_TEMPLATE_NAME_LENGTH = 120;
export const MAX_SETTINGS_DISPLAY_NAME_LENGTH = 120;

export type OrgTemplatesErrorMessageKey =
  | 'meetings.detail.settings.offlineNote'
  | 'meetings.detail.error.rateLimited'
  | 'meetings.detail.error.rateLimitedWait'
  | 'meetings.detail.settings.template.loadOrgError';

export interface FencedKernelErrorCheck {
  mounted: boolean;
  currentScope: string;
  activeScope: string;
  aborted?: boolean;
  currentRequestSeq?: number;
  expectedRequestSeq?: number;
  isSameTenantSessionEpoch: boolean;
}

/**
 * Fail-closed user binding check: requires a non-empty trimmed userId and an
 * exact match against the session's bound user id (#11223).
 */
export function isStrictlyBoundMeetingUser(
  bound: string | null | undefined,
  userId: string | null | undefined,
): boolean {
  return (
    typeof userId === 'string' &&
    userId.trim().length > 0 &&
    typeof bound === 'string' &&
    bound.trim().length > 0 &&
    bound === userId
  );
}

/**
 * Dispatches a kernel error to the session handler only when the card is still
 * mounted on the same scope, request sequence, non-aborted signal, and tenant
 * session epoch (#11223).
 */
export function dispatchFencedKernelError(
  check: FencedKernelErrorCheck,
  report: (err: unknown) => void,
  err: unknown,
): boolean {
  if (!check.mounted) return false;
  if (check.currentScope !== check.activeScope) return false;
  if (check.aborted === true) return false;
  if (
    check.expectedRequestSeq !== undefined &&
    check.currentRequestSeq !== check.expectedRequestSeq
  ) {
    return false;
  }
  if (!check.isSameTenantSessionEpoch) return false;
  report(err);
  return true;
}

/** Returns a positive finite retry delay rounded up to whole seconds, else null (#11223). */
export function sanitizeRetryAfterSeconds(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return Math.ceil(value);
}

/**
 * Formats org-templates query failures so offline and rate-limited outcomes
 * surface distinct messages instead of always falling back to loadOrgError (#11223).
 */
export function formatOrgTemplatesErrorMessage(
  error:
    | {
        reason?: MeetingActionFailureReason;
        retryAfterSeconds?: number | null;
      }
    | null
    | undefined,
  translate: (key: OrgTemplatesErrorMessageKey, params?: Record<string, string>) => string,
): string {
  const reason = error?.reason;
  if (reason === 'offline') {
    return translate('meetings.detail.settings.offlineNote');
  }
  if (reason === 'rate-limited') {
    const seconds = sanitizeRetryAfterSeconds(error?.retryAfterSeconds);
    if (seconds !== null) {
      return translate('meetings.detail.error.rateLimitedWait', {
        seconds: String(seconds),
      });
    }
    return translate('meetings.detail.error.rateLimited');
  }
  return translate('meetings.detail.settings.template.loadOrgError');
}

function isSettingsWhitespaceControl(code: number): boolean {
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

function isSettingsHiddenOrControlCodePoint(cp: number): boolean {
  return (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x00ad ||
    cp === 0x034f ||
    (cp >= 0x0600 && cp <= 0x0605) ||
    cp === 0x061c ||
    cp === 0x06dd ||
    cp === 0x070f ||
    cp === 0x0890 ||
    cp === 0x0891 ||
    cp === 0x08e2 ||
    cp === 0x115f ||
    cp === 0x1160 ||
    (cp >= 0x180b && cp <= 0x180e) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    cp === 0x2800 ||
    cp === 0x3164 ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0xfeff ||
    cp === 0xffa0 ||
    (cp >= 0xfff9 && cp <= 0xfffb) ||
    cp === 0x110bd ||
    cp === 0x110cd ||
    (cp >= 0x13430 && cp <= 0x1343f) ||
    (cp >= 0x1bca0 && cp <= 0x1bca3) ||
    (cp >= 0x1d173 && cp <= 0x1d17a) ||
    (cp >= 0xe0000 && cp <= 0xe007f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

/**
 * Self-contained Hermes-safe UTF-16 code-unit sanitizer for dynamic display text
 * rendered in native Alerts, accessibility labels, and feedback banners (#11223).
 * Drops lone surrogates and hidden control, format, bidi, filler, tag, and
 * variation-selector code points, folds whitespace controls to spaces, NFC-normalizes
 * Vietnamese diacritics, collapses whitespace runs, and bounds by Unicode code points.
 */
export function sanitizeSettingsDisplayText(
  raw: unknown,
  maxCodePoints: number = MAX_SETTINGS_DISPLAY_NAME_LENGTH,
  fallback = '',
): string {
  const safeMax =
    typeof maxCodePoints === 'number' && Number.isFinite(maxCodePoints) && maxCodePoints > 0
      ? Math.floor(maxCodePoints)
      : MAX_SETTINGS_DISPLAY_NAME_LENGTH;
  const safeFallback = typeof fallback === 'string' ? fallback : '';
  if (typeof raw !== 'string' || raw.length === 0) return safeFallback;

  let out = '';
  let chunkStart = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          if (isSettingsHiddenOrControlCodePoint(cp)) {
            if (i > chunkStart) out += raw.slice(chunkStart, i);
            chunkStart = i + 2;
          }
          i += 1;
          continue;
        }
      }
      if (i > chunkStart) out += raw.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      if (i > chunkStart) out += raw.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (isSettingsWhitespaceControl(code)) {
      if (i > chunkStart) out += raw.slice(chunkStart, i);
      out += ' ';
      chunkStart = i + 1;
      continue;
    }
    if (isSettingsHiddenOrControlCodePoint(code)) {
      if (i > chunkStart) out += raw.slice(chunkStart, i);
      chunkStart = i + 1;
    }
  }

  const cleaned =
    chunkStart === 0 ? raw : chunkStart < raw.length ? out + raw.slice(chunkStart) : out;
  const normalized = cleaned.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) return safeFallback;

  const points = Array.from(normalized);
  if (points.length <= safeMax) return normalized;
  const bounded = points.slice(0, safeMax).join('').trim();
  return bounded.length > 0 ? bounded : safeFallback;
}

export interface MeetingSettingsCardProps {
  meetingId: string;
  meetingTitle: string;
  visibility: MeetingVisibility;
  summaryTemplate: MeetingSummaryTemplate;
  minutesTemplate: MinutesTemplateCopy | null;
  recorderUserId: string | null;
  readers: readonly string[];
  orgMembers: readonly OrgMemberSummary[];
  orgMembersLoading?: boolean;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  isRecorder: boolean;
  isReadOnly: boolean;
  isDetailPending: boolean;
  hasLiveDetail: boolean;
  onRefreshMeeting: () => Promise<boolean>;
  onMeetingDeleted: (meetingId: string) => Promise<void>;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type OrgTemplatesQueryError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  epoch?: number;
};

interface LatestMeetingSettingsContext {
  actionsDisabled: boolean;
  canManageReaders: boolean;
  canDelete: boolean;
  isSameTenantEpoch: (activeScope: string, startEpoch: number) => boolean;
  handleExecuteRemoveReader: (
    entry: MeetingReaderEntry,
    activeScope: string,
    startEpoch: number,
  ) => Promise<void>;
  handleExecuteDeleteMeeting: (activeScope: string, startEpoch: number) => Promise<void>;
}

export function MeetingSettingsCard(props: MeetingSettingsCardProps) {
  const {
    meetingId,
    meetingTitle,
    visibility,
    summaryTemplate,
    minutesTemplate,
    recorderUserId,
    readers,
    orgMembers,
    orgMembersLoading = false,
    serverUrl,
    orgSlug,
    userId,
    role,
    isRecorder,
    isReadOnly,
    isDetailPending,
    hasLiveDetail,
    onRefreshMeeting,
    onMeetingDeleted,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [templatePickerOpen, setTemplatePickerOpen] = useState(false);
  const [savingTemplateKey, setSavingTemplateKey] = useState<string | null>(null);
  const [templateSyncPending, setTemplateSyncPending] = useState(false);
  const [templateFeedback, setTemplateFeedback] = useState<{ tone: 'info' | 'warn' | 'danger'; text: string } | null>(null);
  const [retryingOrgTemplates, setRetryingOrgTemplates] = useState(false);
  const [, setSessionBindRevision] = useState(0);

  const [addReaderOpen, setAddReaderOpen] = useState(false);
  const [addingReaderId, setAddingReaderId] = useState<string | null>(null);
  const [removingReaderId, setRemovingReaderId] = useState<string | null>(null);
  const [readersFeedback, setReadersFeedback] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);

  const [deletingMeeting, setDeletingMeeting] = useState(false);
  const [deleteFeedback, setDeleteFeedback] = useState<{ tone: 'danger'; text: string } | null>(null);

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const orgTemplatesQuerySeqRef = useRef(0);
  const retryingOrgTemplatesRef = useRef(false);
  const retrySeqRef = useRef(0);
  const confirmAlertOpenRef = useRef(false);
  const alertSeqRef = useRef(0);
  const revokedQueryErrRef = useRef<Error | null>(null);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
  const scopeRef = useRef(currentScope);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const onRefreshMeetingRef = useRef(onRefreshMeeting);
  const onMeetingDeletedRef = useRef(onMeetingDeleted);
  const latestRef = useRef<LatestMeetingSettingsContext | null>(null);

  const orgTemplatesQueryKey = useMemo(
    () => ['meetings', 'org-templates', serverUrl, orgSlug, userId ?? ''] as const,
    [serverUrl, orgSlug, userId],
  );

  function purgeOrgTemplatesCache(queryKey: readonly unknown[]) {
    try {
      void Promise.resolve(qc.cancelQueries({ queryKey, exact: true })).catch(() => undefined);
    } catch {
      // Never block scope teardown or revocation on synchronous cancel failures.
    }
    try {
      qc.removeQueries({ queryKey, exact: true });
    } catch {
      // Never block scope teardown or revocation on synchronous cache purge failures.
    }
  }

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
    onMeetingNotFoundRef.current = onMeetingNotFound;
    onRefreshMeetingRef.current = onRefreshMeeting;
    onMeetingDeletedRef.current = onMeetingDeleted;
  }, [onScopeRevoked, onMeetingNotFound, onRefreshMeeting, onMeetingDeleted]);

  function resetInteractiveState() {
    requestSeqRef.current += 1;
    orgTemplatesQuerySeqRef.current += 1;
    retrySeqRef.current += 1;
    alertSeqRef.current += 1;
    actingRef.current = false;
    retryingOrgTemplatesRef.current = false;
    confirmAlertOpenRef.current = false;
    if (!mountedRef.current) return;
    setTemplatePickerOpen(false);
    setSavingTemplateKey(null);
    setTemplateSyncPending(false);
    setTemplateFeedback(null);
    setRetryingOrgTemplates(false);
    setAddReaderOpen(false);
    setAddingReaderId(null);
    setRemovingReaderId(null);
    setReadersFeedback(null);
    setDeletingMeeting(false);
    setDeleteFeedback(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      resetInteractiveState();
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    revokedQueryErrRef.current = null;
    resetInteractiveState();
    return () => {
      purgeOrgTemplatesCache(orgTemplatesQueryKey);
    };
  }, [currentScope, orgTemplatesQueryKey, qc]);

  const hasStrictUserBinding = isStrictlyBoundMeetingUser(session.boundUserId(), userId);

  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    let wasValid = isStrictlyBoundMeetingUser(session.boundUserId(), userId);
    if (wasValid && !hasStrictUserBinding && mountedRef.current) {
      setSessionBindRevision((n) => n + 1);
    }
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
        serverUrl.trim().length > 0 &&
        orgSlug.trim().length > 0 &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        isStrictlyBoundMeetingUser(bound, userId);
      if (!stillValid) {
        wasValid = false;
        resetInteractiveState();
        purgeOrgTemplatesCache(orgTemplatesQueryKey);
      } else if (!wasValid) {
        wasValid = true;
        if (mountedRef.current) {
          setSessionBindRevision((n) => n + 1);
        }
      }
    });
  }, [serverUrl, orgSlug, userId, meetingId, orgTemplatesQueryKey, qc, hasStrictUserBinding]);

  const canSwitchTemplate = canSwitchMeetingTemplate({
    isRecorder,
    role,
    isReadOnly: false,
  });
  const canManageReaders = canManageMeetingReaders({
    visibility,
    isRecorder,
    role,
    isReadOnly: false,
  });
  const canDelete = canDeleteMeeting({
    isRecorder,
    role,
    isReadOnly: false,
  });

  useEffect(() => {
    if (isReadOnly || !canSwitchTemplate) {
      orgTemplatesQuerySeqRef.current += 1;
      retrySeqRef.current += 1;
      setTemplatePickerOpen(false);
      retryingOrgTemplatesRef.current = false;
      setRetryingOrgTemplates(false);
      purgeOrgTemplatesCache(orgTemplatesQueryKey);
    }
  }, [isReadOnly, canSwitchTemplate, orgTemplatesQueryKey, qc]);

  useEffect(() => {
    setTemplateSyncPending(false);
  }, [summaryTemplate, minutesTemplate]);

  useEffect(() => {
    if (isReadOnly || !canManageReaders) {
      setAddReaderOpen(false);
    }
  }, [isReadOnly, canManageReaders]);

  useEffect(() => {
    if (isReadOnly) {
      alertSeqRef.current += 1;
      confirmAlertOpenRef.current = false;
    }
  }, [isReadOnly]);

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      !cur.readOnly &&
      serverUrl.trim().length > 0 &&
      orgSlug.trim().length > 0 &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isStrictlyBoundMeetingUser(bound, userId)
    );
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      isSameTenantSessionEpoch(startEpoch)
    );
  }

  function reportFencedKernelError(
    activeScope: string,
    startEpoch: number,
    options: { signal?: AbortSignal; currentSeq?: number; expectedSeq?: number },
    err: unknown,
  ): void {
    dispatchFencedKernelError(
      {
        mounted: mountedRef.current,
        currentScope: scopeRef.current,
        activeScope,
        aborted: options.signal?.aborted === true,
        currentRequestSeq: options.currentSeq,
        expectedRequestSeq: options.expectedSeq,
        isSameTenantSessionEpoch: isSameTenantSessionEpoch(startEpoch),
      },
      (kernelErr) => {
        void session.reportKernelError(kernelErr);
      },
      err,
    );
  }

  function formatOutcomeError(outcome: {
    reason: MeetingActionFailureReason;
    retryAfterSeconds?: number | null;
  }): string {
    const waitSeconds = sanitizeRetryAfterSeconds(outcome.retryAfterSeconds);
    if (outcome.reason === 'rate-limited' && waitSeconds !== null) {
      return t('meetings.detail.error.rateLimitedWait', {
        seconds: String(waitSeconds),
      });
    }
    return t(safeMeetingErrorKey(outcome.reason));
  }

  const orgTemplatesQuery = useQuery<MinutesTemplateView[], OrgTemplatesQueryError>({
    queryKey: orgTemplatesQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = scopeRef.current;
      const querySeq = ++orgTemplatesQuerySeqRef.current;

      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }

      const outcome = await loadMeetingOrgTemplates(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) =>
            reportFencedKernelError(
              activeScope,
              startEpoch,
              {
                signal,
                currentSeq: orgTemplatesQuerySeqRef.current,
                expectedSeq: querySeq,
              },
              err,
            ),
        },
        { isRecorder, role },
      );

      const stillActive =
        !signal.aborted &&
        orgTemplatesQuerySeqRef.current === querySeq &&
        isSameTenantEpoch(activeScope, startEpoch);

      if (!stillActive) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: sanitizeRetryAfterSeconds(outcome.retryAfterSeconds),
          epoch: startEpoch,
        });
      }

      return outcome.value;
    },
    enabled: templatePickerOpen && canSwitchTemplate && !isReadOnly && hasStrictUserBinding,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    if (!orgTemplatesQuery.isError) {
      revokedQueryErrRef.current = null;
      return;
    }
    const err = orgTemplatesQuery.error;
    if (
      err &&
      err !== revokedQueryErrRef.current &&
      (err.reason === 'module-disabled' || err.reason === 'auth')
    ) {
      const errEpoch = typeof err.epoch === 'number' ? err.epoch : meetingsCache.epoch();
      if (!isSameTenantSessionEpoch(errEpoch)) {
        return;
      }
      revokedQueryErrRef.current = err;
      purgeOrgTemplatesCache(orgTemplatesQueryKey);
      onScopeRevokedRef.current();
    }
  }, [orgTemplatesQuery.isError, orgTemplatesQuery.error, serverUrl, orgSlug, userId, orgTemplatesQueryKey, qc]);

  const orgTemplates = orgTemplatesQuery.data ?? [];
  const untitledMeetingLabel = t('meetings.upcoming.untitled');
  const orgTemplateFallbackLabel = t('meetings.detail.settings.template.orgBadge');
  const customTemplateFallbackLabel = t('meetings.detail.settings.template.customBadge');
  const safeMeetingTitle = sanitizeSettingsDisplayText(
    meetingTitle,
    MAX_SETTINGS_TITLE_LENGTH,
    untitledMeetingLabel,
  );
  const activeTemplateInfo = resolveActiveMeetingTemplateLabel({
    summaryTemplate,
    minutesTemplate,
    translateBuiltIn: (code) => t(builtInSummaryTemplateLabelKey(code)),
  });
  const safeActiveTemplateLabel = activeTemplateInfo.isCustom
    ? sanitizeSettingsDisplayText(
        activeTemplateInfo.label,
        MAX_SETTINGS_TEMPLATE_NAME_LENGTH,
        customTemplateFallbackLabel,
      )
    : activeTemplateInfo.label;
  const orgTemplatesErrorText = formatOrgTemplatesErrorMessage(orgTemplatesQuery.error, t);

  const visibilityMode = resolveMeetingVisibilityMode(visibility);
  const visibilityBadgeLabel =
    visibilityMode === 'org'
      ? t('meetings.visibility.org')
      : visibilityMode === 'private'
        ? t('meetings.detail.settings.readers.visibilityPrivate')
        : t('meetings.visibility.attendees');

  const unknownMemberLabel = t('meetings.detail.actionItem.unknownMember');
  const readerEntries = useMemo(
    () =>
      buildMeetingReaderEntries({
        recorderUserId,
        readers,
        members: orgMembers,
        unknownMemberLabel,
        canRemoveNonRecorder: canManageReaders,
      }),
    [recorderUserId, readers, orgMembers, unknownMemberLabel, canManageReaders],
  );

  const addableCandidates = useMemo(
    () =>
      canManageReaders
        ? listAddableReaderCandidates({
            recorderUserId,
            readers,
            members: orgMembers,
            unknownMemberLabel,
          })
        : [],
    [canManageReaders, recorderUserId, readers, orgMembers, unknownMemberLabel],
  );

  const anyBusy =
    savingTemplateKey !== null ||
    addingReaderId !== null ||
    removingReaderId !== null ||
    deletingMeeting;
  const actionsDisabled = isReadOnly || isDetailPending || !hasLiveDetail;

  async function handleSelectBuiltInTemplate(code: BuiltInSummaryTemplate) {
    if (
      !mountedRef.current ||
      actingRef.current ||
      confirmAlertOpenRef.current ||
      anyBusy ||
      actionsDisabled ||
      !canSwitchTemplate
    ) {
      return;
    }
    if (
      !templateSyncPending &&
      isBuiltInTemplateActive({ summaryTemplate, minutesTemplate, candidate: code })
    ) {
      setTemplatePickerOpen(false);
      return;
    }

    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;

    const seq = ++requestSeqRef.current;
    actingRef.current = true;
    setSavingTemplateKey(code);
    setTemplateFeedback(null);

    try {
      const outcome = await setMeetingSummaryTemplate(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) =>
            reportFencedKernelError(
              activeScope,
              startEpoch,
              {
                currentSeq: requestSeqRef.current,
                expectedSeq: seq,
              },
              err,
            ),
        },
        {
          meetingId,
          summaryTemplate: code,
          isRecorder,
          role,
        },
      );

      if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeOrgTemplatesCache(orgTemplatesQueryKey);
          onScopeRevokedRef.current();
        } else if (outcome.reason === 'not-found') {
          onMeetingNotFoundRef.current();
        }
        if (requestSeqRef.current === seq && mountedRef.current && scopeRef.current === activeScope) {
          setTemplateFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        }
        return;
      }

      const detailQueryKey = ['meetings', 'detail', serverUrl, orgSlug, userId ?? '', meetingId] as const;
      qc.setQueryData<{ meeting: { id: string; summaryTemplate: MeetingSummaryTemplate; minutesTemplate: MinutesTemplateCopy | null } } & Record<string, unknown>>(
        detailQueryKey,
        (prev) =>
          prev && prev.meeting && prev.meeting.id === meetingId
            ? {
                ...prev,
                meeting: {
                  ...prev.meeting,
                  summaryTemplate: code,
                  minutesTemplate: null,
                },
              }
            : prev,
      );

      let refreshedOk = false;
      try {
        refreshedOk = await onRefreshMeetingRef.current();
      } catch {
        refreshedOk = false;
      }
      if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;
      await Promise.all([
        qc
          .invalidateQueries({ queryKey: ['meetings', 'list', serverUrl, orgSlug, userId ?? ''] })
          .catch(() => undefined),
        qc
          .invalidateQueries({
            queryKey: ['meetings', 'summary-status', serverUrl, orgSlug, userId ?? '', meetingId],
            exact: true,
          })
          .catch(() => undefined),
        ...(!refreshedOk
          ? [qc.invalidateQueries({ queryKey: detailQueryKey, exact: true }).catch(() => undefined)]
          : []),
      ]);
      if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;

      const label = t(builtInSummaryTemplateLabelKey(code));
      setTemplateSyncPending(!refreshedOk);
      setTemplatePickerOpen(false);
      setTemplateFeedback({
        tone: refreshedOk ? 'info' : 'warn',
        text: t(
          refreshedOk
            ? 'meetings.detail.settings.template.updatedSuccess'
            : 'meetings.detail.settings.template.syncPending',
          { name: label },
        ),
      });
    } finally {
      if (requestSeqRef.current === seq && scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setSavingTemplateKey(null);
        }
      }
    }
  }

  async function handleSelectCustomTemplate(tpl: MinutesTemplateView) {
    if (
      !mountedRef.current ||
      actingRef.current ||
      confirmAlertOpenRef.current ||
      anyBusy ||
      actionsDisabled ||
      !canSwitchTemplate
    ) {
      return;
    }

    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;

    const seq = ++requestSeqRef.current;
    actingRef.current = true;
    setSavingTemplateKey(`custom:${tpl.id}`);
    setTemplateFeedback(null);

    try {
      const outcome = await setMeetingSummaryTemplate(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) =>
            reportFencedKernelError(
              activeScope,
              startEpoch,
              {
                currentSeq: requestSeqRef.current,
                expectedSeq: seq,
              },
              err,
            ),
        },
        {
          meetingId,
          summaryTemplate: 'custom',
          templateId: tpl.id,
          isRecorder,
          role,
        },
      );

      if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeOrgTemplatesCache(orgTemplatesQueryKey);
          onScopeRevokedRef.current();
        } else if (outcome.reason === 'not-found') {
          onMeetingNotFoundRef.current();
        } else if (
          outcome.reason === 'minutes-template-not-found' ||
          outcome.reason === 'minutes-template-archived'
        ) {
          void qc
            .invalidateQueries({ queryKey: orgTemplatesQueryKey, exact: true })
            .catch(() => undefined);
        }
        if (requestSeqRef.current === seq && mountedRef.current && scopeRef.current === activeScope) {
          setTemplateFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        }
        return;
      }

      const detailQueryKey = ['meetings', 'detail', serverUrl, orgSlug, userId ?? '', meetingId] as const;
      let refreshedOk = false;
      try {
        refreshedOk = await onRefreshMeetingRef.current();
      } catch {
        refreshedOk = false;
      }
      if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;
      await Promise.all([
        qc
          .invalidateQueries({ queryKey: ['meetings', 'list', serverUrl, orgSlug, userId ?? ''] })
          .catch(() => undefined),
        qc
          .invalidateQueries({
            queryKey: ['meetings', 'summary-status', serverUrl, orgSlug, userId ?? '', meetingId],
            exact: true,
          })
          .catch(() => undefined),
        ...(!refreshedOk
          ? [qc.invalidateQueries({ queryKey: detailQueryKey, exact: true }).catch(() => undefined)]
          : []),
      ]);
      if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;

      const safeTemplateName = sanitizeSettingsDisplayText(
        tpl.name,
        MAX_SETTINGS_TEMPLATE_NAME_LENGTH,
        orgTemplateFallbackLabel,
      );
      setTemplateSyncPending(!refreshedOk);
      setTemplatePickerOpen(false);
      setTemplateFeedback({
        tone: refreshedOk ? 'info' : 'warn',
        text: t(
          refreshedOk
            ? 'meetings.detail.settings.template.updatedSuccess'
            : 'meetings.detail.settings.template.syncPending',
          { name: safeTemplateName },
        ),
      });
    } finally {
      if (requestSeqRef.current === seq && scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setSavingTemplateKey(null);
        }
      }
    }
  }

  async function handleAddReader(targetUserId: string, displayName: string) {
    if (
      !mountedRef.current ||
      actingRef.current ||
      confirmAlertOpenRef.current ||
      anyBusy ||
      actionsDisabled ||
      !canManageReaders
    ) {
      return;
    }

    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;

    const seq = ++requestSeqRef.current;
    actingRef.current = true;
    setAddingReaderId(targetUserId);
    setReadersFeedback(null);

    try {
      const outcome = await addMeetingReader(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) =>
            reportFencedKernelError(
              activeScope,
              startEpoch,
              {
                currentSeq: requestSeqRef.current,
                expectedSeq: seq,
              },
              err,
            ),
        },
        {
          meetingId,
          userId: targetUserId,
          visibility,
          recorderUserId,
          existingReaders: readers,
          isRecorder,
          role,
        },
      );

      if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeOrgTemplatesCache(orgTemplatesQueryKey);
          onScopeRevokedRef.current();
        } else if (outcome.reason === 'not-found') {
          onMeetingNotFoundRef.current();
        } else if (outcome.reason === 'reader-already-added') {
          try {
            void Promise.resolve(onRefreshMeetingRef.current()).catch(() => undefined);
          } catch {
            // Ignore unexpected synchronous refresh failures.
          }
        }
        if (requestSeqRef.current === seq && mountedRef.current && scopeRef.current === activeScope) {
          setReadersFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        }
        return;
      }

      try {
        await onRefreshMeetingRef.current();
      } catch {
        // Ignore refresh rejections; reader was already added on the server.
      }
      if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;
      await qc
        .invalidateQueries({ queryKey: ['meetings', 'list', serverUrl, orgSlug, userId ?? ''] })
        .catch(() => undefined);
      if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;

      const safeDisplayName = sanitizeSettingsDisplayText(
        displayName,
        MAX_SETTINGS_DISPLAY_NAME_LENGTH,
        unknownMemberLabel,
      );
      setAddReaderOpen(false);
      setReadersFeedback({
        tone: 'info',
        text: t('meetings.detail.settings.readers.addedSuccess', { name: safeDisplayName }),
      });
    } finally {
      if (requestSeqRef.current === seq && scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setAddingReaderId(null);
        }
      }
    }
  }

  async function handleExecuteRemoveReader(
    entry: MeetingReaderEntry,
    activeScope: string,
    startEpoch: number,
  ) {
    if (
      !mountedRef.current ||
      !isSameTenantEpoch(activeScope, startEpoch) ||
      actingRef.current ||
      confirmAlertOpenRef.current ||
      anyBusy ||
      actionsDisabled ||
      !canManageReaders
    ) {
      return;
    }
    const seq = ++requestSeqRef.current;
    actingRef.current = true;
    setRemovingReaderId(entry.userId);
    setReadersFeedback(null);

    try {
      const outcome = await removeMeetingReader(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) =>
            reportFencedKernelError(
              activeScope,
              startEpoch,
              {
                currentSeq: requestSeqRef.current,
                expectedSeq: seq,
              },
              err,
            ),
        },
        {
          meetingId,
          userId: entry.userId,
          visibility,
          recorderUserId,
          isRecorder,
          role,
          confirmed: true,
        },
      );

      if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeOrgTemplatesCache(orgTemplatesQueryKey);
          onScopeRevokedRef.current();
        } else if (outcome.reason === 'not-found') {
          onMeetingNotFoundRef.current();
        }
        if (requestSeqRef.current === seq && mountedRef.current && scopeRef.current === activeScope) {
          setReadersFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        }
        return;
      }

      try {
        await onRefreshMeetingRef.current();
      } catch {
        // Ignore refresh rejections; reader was already removed on the server.
      }
      if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;
      await qc
        .invalidateQueries({ queryKey: ['meetings', 'list', serverUrl, orgSlug, userId ?? ''] })
        .catch(() => undefined);
      if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;

      const safeDisplayName = sanitizeSettingsDisplayText(
        entry.displayName,
        MAX_SETTINGS_DISPLAY_NAME_LENGTH,
        unknownMemberLabel,
      );
      setReadersFeedback({
        tone: 'info',
        text: t('meetings.detail.settings.readers.removedSuccess', { name: safeDisplayName }),
      });
    } finally {
      if (requestSeqRef.current === seq && scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setRemovingReaderId(null);
        }
      }
    }
  }

  async function handleExecuteDeleteMeeting(activeScope: string, startEpoch: number) {
    if (
      !mountedRef.current ||
      !isSameTenantEpoch(activeScope, startEpoch) ||
      actingRef.current ||
      confirmAlertOpenRef.current ||
      anyBusy ||
      actionsDisabled ||
      !canDelete
    ) {
      return;
    }
    const seq = ++requestSeqRef.current;
    actingRef.current = true;
    setDeletingMeeting(true);
    setDeleteFeedback(null);

    try {
      const outcome = await deleteMeeting(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) =>
            reportFencedKernelError(
              activeScope,
              startEpoch,
              {
                currentSeq: requestSeqRef.current,
                expectedSeq: seq,
              },
              err,
            ),
        },
        {
          meetingId,
          isRecorder,
          role,
          confirmed: true,
        },
      );

      if (!outcome.ok) {
        if (requestSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeOrgTemplatesCache(orgTemplatesQueryKey);
          onScopeRevokedRef.current();
        } else if (outcome.reason === 'not-found') {
          onMeetingNotFoundRef.current();
        }
        if (requestSeqRef.current === seq && mountedRef.current && scopeRef.current === activeScope) {
          setDeleteFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        }
        return;
      }

      if (isSameTenantSessionEpoch(startEpoch)) {
        try {
          await onMeetingDeletedRef.current(meetingId);
        } catch {
          // Ignore unexpected callback rejections after server deletion succeeded.
        }
      }
    } finally {
      if (requestSeqRef.current === seq && scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setDeletingMeeting(false);
        }
      }
    }
  }

  useEffect(() => {
    latestRef.current = {
      actionsDisabled,
      canManageReaders,
      canDelete,
      isSameTenantEpoch,
      handleExecuteRemoveReader,
      handleExecuteDeleteMeeting,
    };
  });

  function handleConfirmRemoveReader(entry: MeetingReaderEntry) {
    if (
      !mountedRef.current ||
      entry.isRecorder ||
      !entry.canRemove ||
      !canManageReaders ||
      actionsDisabled ||
      anyBusy ||
      actingRef.current ||
      confirmAlertOpenRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const alertSeq = ++alertSeqRef.current;
    confirmAlertOpenRef.current = true;
    let handled = false;
    const releaseAlertGuard = () => {
      if (alertSeqRef.current === alertSeq) {
        confirmAlertOpenRef.current = false;
      }
    };

    const safeReaderName = sanitizeSettingsDisplayText(
      entry.displayName,
      MAX_SETTINGS_DISPLAY_NAME_LENGTH,
      unknownMemberLabel,
    );

    try {
      Alert.alert(
        t('meetings.detail.settings.readers.removeConfirmTitle'),
        t('meetings.detail.settings.readers.removeConfirmBody', { name: safeReaderName }),
        [
          {
            text: t('meetings.detail.settings.readers.removeCancel'),
            style: 'cancel',
            onPress: () => {
              handled = true;
              releaseAlertGuard();
            },
          },
          {
            text: t('meetings.detail.settings.readers.removeConfirmAction'),
            style: 'destructive',
            onPress: () => {
              if (handled) return;
              handled = true;
              const stillCurrentAlert = alertSeqRef.current === alertSeq;
              releaseAlertGuard();
              const latest = latestRef.current;
              if (
                !stillCurrentAlert ||
                !latest ||
                latest.actionsDisabled ||
                !latest.canManageReaders ||
                !latest.isSameTenantEpoch(activeScope, startEpoch)
              ) {
                return;
              }
              void latest.handleExecuteRemoveReader(entry, activeScope, startEpoch);
            },
          },
        ],
        {
          cancelable: true,
          onDismiss: () => {
            handled = true;
            releaseAlertGuard();
          },
        },
      );
    } catch {
      releaseAlertGuard();
    }
  }

  function handleConfirmDeleteMeeting() {
    if (
      !mountedRef.current ||
      !canDelete ||
      actionsDisabled ||
      anyBusy ||
      actingRef.current ||
      confirmAlertOpenRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const alertSeq = ++alertSeqRef.current;
    confirmAlertOpenRef.current = true;
    let handled = false;
    const releaseAlertGuard = () => {
      if (alertSeqRef.current === alertSeq) {
        confirmAlertOpenRef.current = false;
      }
    };

    try {
      Alert.alert(
        t('meetings.detail.settings.delete.confirmTitle'),
        t('meetings.detail.settings.delete.confirmBody', { title: safeMeetingTitle }),
        [
          {
            text: t('meetings.detail.settings.delete.cancel'),
            style: 'cancel',
            onPress: () => {
              handled = true;
              releaseAlertGuard();
            },
          },
          {
            text: t('meetings.detail.settings.delete.confirmAction'),
            style: 'destructive',
            onPress: () => {
              if (handled) return;
              handled = true;
              const stillCurrentAlert = alertSeqRef.current === alertSeq;
              releaseAlertGuard();
              const latest = latestRef.current;
              if (
                !stillCurrentAlert ||
                !latest ||
                latest.actionsDisabled ||
                !latest.canDelete ||
                !latest.isSameTenantEpoch(activeScope, startEpoch)
              ) {
                return;
              }
              void latest.handleExecuteDeleteMeeting(activeScope, startEpoch);
            },
          },
        ],
        {
          cancelable: true,
          onDismiss: () => {
            handled = true;
            releaseAlertGuard();
          },
        },
      );
    } catch {
      releaseAlertGuard();
    }
  }

  function handleRetryOrgTemplates() {
    if (
      !mountedRef.current ||
      retryingOrgTemplatesRef.current ||
      orgTemplatesQuery.isFetching ||
      actingRef.current ||
      confirmAlertOpenRef.current ||
      anyBusy ||
      isReadOnly ||
      !canSwitchTemplate
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const seq = ++retrySeqRef.current;
    retryingOrgTemplatesRef.current = true;
    setRetryingOrgTemplates(true);

    let refetchPromise: Promise<unknown>;
    try {
      refetchPromise = Promise.resolve(orgTemplatesQuery.refetch());
    } catch {
      if (retrySeqRef.current === seq && scopeRef.current === activeScope) {
        retryingOrgTemplatesRef.current = false;
        if (mountedRef.current) {
          setRetryingOrgTemplates(false);
        }
      }
      return;
    }

    void refetchPromise
      .catch(() => undefined)
      .finally(() => {
        if (retrySeqRef.current === seq && scopeRef.current === activeScope) {
          retryingOrgTemplatesRef.current = false;
          if (mountedRef.current) {
            setRetryingOrgTemplates(false);
          }
        }
      });
  }

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <SectionHeading>{t('meetings.detail.settings.heading')}</SectionHeading>

      {isReadOnly && isRecorder && role !== 'viewer' ? (
        <View accessibilityLiveRegion="polite">
          <Banner tone="warn">
            <Body tone="warning">{t('meetings.detail.settings.offlineNote')}</Body>
          </Banner>
        </View>
      ) : null}

      <View style={{ gap: 8 }}>
        <View style={styles.row}>
          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
            {t('meetings.detail.settings.template.label')}
          </Text>
          <View style={styles.actionsRow}>
            <Badge label={safeActiveTemplateLabel} tone="info" />
            {activeTemplateInfo.isCustom ? (
              <Badge label={t('meetings.detail.settings.template.customBadge')} tone="info" />
            ) : null}
          </View>
        </View>
        <Body tone="muted">{t('meetings.detail.settings.template.hint')}</Body>

        {canSwitchTemplate ? (
          <View style={{ gap: 8 }}>
            <SecondaryButton
              label={
                savingTemplateKey !== null
                  ? t('meetings.detail.settings.template.saving')
                  : templatePickerOpen
                    ? t('meetings.detail.settings.template.closeButton')
                    : t('meetings.detail.settings.template.changeButton')
              }
              accessibilityLabel={t('meetings.detail.settings.template.changeA11y', {
                name: safeActiveTemplateLabel,
              })}
              expanded={templatePickerOpen}
              busy={savingTemplateKey !== null}
              disabled={actionsDisabled || anyBusy}
              onPress={() => {
                if (actingRef.current || confirmAlertOpenRef.current || anyBusy || actionsDisabled) {
                  return;
                }
                setTemplateFeedback(null);
                setTemplatePickerOpen((prev) => !prev);
              }}
            />

            {templatePickerOpen ? (
              <View style={{ gap: 10, paddingTop: 4 }}>
                <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                  {t('meetings.detail.settings.template.builtInHeading')}
                </Text>
                <View style={{ gap: 8 }}>
                  {BUILT_IN_SUMMARY_TEMPLATES.map((code) => {
                    const label = t(builtInSummaryTemplateLabelKey(code));
                    const isActive = isBuiltInTemplateActive({
                      summaryTemplate,
                      minutesTemplate,
                      candidate: code,
                    });
                    const isSavingThis = savingTemplateKey === code;
                    const disabled = actionsDisabled || anyBusy;
                    return (
                      <Pressable
                        key={code}
                        accessibilityRole="button"
                        accessibilityLabel={t('meetings.detail.settings.template.selectA11y', {
                          name: label,
                        })}
                        accessibilityState={{
                          selected: isActive,
                          disabled,
                          busy: isSavingThis,
                        }}
                        disabled={disabled}
                        onPress={() => void handleSelectBuiltInTemplate(code)}
                        style={{
                          minHeight: 48,
                          paddingHorizontal: 12,
                          paddingVertical: 10,
                          borderRadius: 10,
                          borderWidth: isActive ? 2 : 1,
                          borderColor: isActive ? palette.primary : palette.border,
                          backgroundColor: isActive ? palette.badgeBg : palette.background,
                          flexDirection: 'row',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                          opacity: disabled ? 0.55 : 1,
                        }}
                      >
                        <Text
                          style={[
                            styles.body,
                            {
                              color: isActive ? palette.badgeText : palette.text,
                              fontWeight: isActive ? '700' : '500',
                              flex: 1,
                            },
                          ]}
                        >
                          {label}
                        </Text>
                        {isSavingThis ? (
                          <ActivityIndicator
                            color={palette.primary}
                            accessibilityLabel={t('meetings.detail.settings.template.saving')}
                          />
                        ) : isActive ? (
                          <Badge
                            label={t('meetings.detail.settings.template.activeBadge')}
                            tone="info"
                          />
                        ) : null}
                      </Pressable>
                    );
                  })}
                </View>

                <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                  {t('meetings.detail.settings.template.orgHeading')}
                </Text>

                {orgTemplatesQuery.isPending ? (
                  <View
                    accessibilityLiveRegion="polite"
                    style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}
                  >
                    <ActivityIndicator
                      accessibilityLabel={t('meetings.detail.settings.template.loadingOrg')}
                    />
                    <Body tone="muted">{t('meetings.detail.settings.template.loadingOrg')}</Body>
                  </View>
                ) : orgTemplatesQuery.isError ? (
                  <View style={{ gap: 8 }}>
                    <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                      <Banner tone="danger">
                        <Body tone="danger">{orgTemplatesErrorText}</Body>
                      </Banner>
                    </View>
                    <SecondaryButton
                      label={t('meetings.prep.retry')}
                      busy={orgTemplatesQuery.isFetching || retryingOrgTemplates}
                      disabled={isReadOnly || anyBusy || orgTemplatesQuery.isFetching || retryingOrgTemplates}
                      onPress={handleRetryOrgTemplates}
                    />
                  </View>
                ) : orgTemplates.length === 0 ? (
                  <Body tone="muted">{t('meetings.detail.settings.template.emptyOrg')}</Body>
                ) : (
                  <View style={{ gap: 8 }}>
                    {orgTemplates.map((tpl) => {
                      const isSavingThis = savingTemplateKey === `custom:${tpl.id}`;
                      const disabled = actionsDisabled || anyBusy;
                      const safeTplName = sanitizeSettingsDisplayText(
                        tpl.name,
                        MAX_SETTINGS_TEMPLATE_NAME_LENGTH,
                        orgTemplateFallbackLabel,
                      );
                      return (
                        <Pressable
                          key={tpl.id}
                          accessibilityRole="button"
                          accessibilityLabel={t('meetings.detail.settings.template.selectA11y', {
                            name: safeTplName,
                          })}
                          accessibilityState={{
                            disabled,
                            busy: isSavingThis,
                          }}
                          disabled={disabled}
                          onPress={() => void handleSelectCustomTemplate(tpl)}
                          style={{
                            minHeight: 48,
                            paddingHorizontal: 12,
                            paddingVertical: 10,
                            borderRadius: 10,
                            borderWidth: 1,
                            borderColor: palette.border,
                            backgroundColor: palette.background,
                            flexDirection: 'row',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            opacity: disabled ? 0.55 : 1,
                          }}
                        >
                          <View style={{ flex: 1, gap: 2 }}>
                            <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                              {safeTplName}
                            </Text>
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('meetings.detail.settings.template.sectionCount', {
                                count: String(tpl.sections.length),
                              })}
                            </Text>
                          </View>
                          {isSavingThis ? (
                            <ActivityIndicator
                              color={palette.primary}
                              accessibilityLabel={t('meetings.detail.settings.template.saving')}
                            />
                          ) : (
                            <Badge
                              label={t('meetings.detail.settings.template.orgBadge')}
                              tone="info"
                            />
                          )}
                        </Pressable>
                      );
                    })}
                  </View>
                )}
              </View>
            ) : null}
          </View>
        ) : null}

        {templateFeedback ? (
          <View
            accessibilityLiveRegion="polite"
            {...(templateFeedback.tone === 'danger' ? { accessibilityRole: 'alert' as const } : {})}
          >
            <Banner tone={templateFeedback.tone}>
              <Body
                tone={
                  templateFeedback.tone === 'danger'
                    ? 'danger'
                    : templateFeedback.tone === 'warn'
                      ? 'warning'
                      : 'normal'
                }
              >
                {templateFeedback.text}
              </Body>
            </Banner>
          </View>
        ) : null}
      </View>

      <View style={{ height: 1, backgroundColor: palette.border }} />

      <View style={{ gap: 8 }}>
        <View style={styles.row}>
          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
            {t('meetings.detail.settings.readers.heading')}
          </Text>
          <Badge label={visibilityBadgeLabel} tone="info" />
        </View>

        {visibilityMode === 'org' ? (
          <Body tone="muted">{t('meetings.detail.settings.readers.orgWideNotice')}</Body>
        ) : visibilityMode === 'private' ? (
          <Body tone="muted">{t('meetings.detail.settings.readers.privateNotice')}</Body>
        ) : (
          <View style={{ gap: 8 }}>
            <Body tone="muted">{t('meetings.detail.settings.readers.attendeesHint')}</Body>
            <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
              {t('meetings.detail.settings.readers.countLabel', {
                count: String(readerEntries.length),
              })}
            </Text>

            <View style={{ gap: 8 }}>
              {readerEntries.map((entry) => {
                const isRemovingThis = removingReaderId === entry.userId;
                const safeReaderName = sanitizeSettingsDisplayText(
                  entry.displayName,
                  MAX_SETTINGS_DISPLAY_NAME_LENGTH,
                  unknownMemberLabel,
                );
                return (
                  <View
                    key={entry.userId}
                    style={[
                      styles.row,
                      {
                        minHeight: 48,
                        paddingHorizontal: 12,
                        paddingVertical: 8,
                        borderRadius: 10,
                        borderWidth: 1,
                        borderColor: palette.border,
                        backgroundColor: palette.background,
                      },
                    ]}
                  >
                    <View style={{ flex: 1, minWidth: 140 }}>
                      <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                        {safeReaderName}
                      </Text>
                    </View>
                    {entry.isRecorder ? (
                      <Badge
                        label={t('meetings.detail.settings.readers.recorderBadge')}
                        tone="info"
                      />
                    ) : entry.canRemove ? (
                      <SecondaryButton
                        label={
                          isRemovingThis
                            ? t('meetings.detail.settings.readers.removing')
                            : t('meetings.detail.settings.readers.removeButton')
                        }
                        accessibilityLabel={t('meetings.detail.settings.readers.removeA11y', {
                          name: safeReaderName,
                        })}
                        busy={isRemovingThis}
                        disabled={actionsDisabled || anyBusy}
                        onPress={() => handleConfirmRemoveReader(entry)}
                      />
                    ) : null}
                  </View>
                );
              })}
            </View>

            {canManageReaders ? (
              <View style={{ gap: 8 }}>
                <SecondaryButton
                  label={
                    addReaderOpen
                      ? t('meetings.detail.settings.readers.closeAddButton')
                      : t('meetings.detail.settings.readers.addButton')
                  }
                  accessibilityLabel={t('meetings.detail.settings.readers.addA11y')}
                  expanded={addReaderOpen}
                  disabled={actionsDisabled || anyBusy}
                  onPress={() => {
                    if (actingRef.current || confirmAlertOpenRef.current || anyBusy || actionsDisabled) {
                      return;
                    }
                    setReadersFeedback(null);
                    setAddReaderOpen((prev) => !prev);
                  }}
                />

                {addReaderOpen ? (
                  orgMembersLoading ? (
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                      <ActivityIndicator
                        accessibilityLabel={t('meetings.detail.settings.readers.loadingMembers')}
                      />
                      <Body tone="muted">
                        {t('meetings.detail.settings.readers.loadingMembers')}
                      </Body>
                    </View>
                  ) : addableCandidates.length === 0 ? (
                    <Body tone="muted">{t('meetings.detail.settings.readers.noCandidates')}</Body>
                  ) : (
                    <View style={{ gap: 8 }}>
                      {addableCandidates.map((candidate) => {
                        const isAddingThis = addingReaderId === candidate.userId;
                        const disabled = actionsDisabled || anyBusy;
                        const safeCandidateName = sanitizeSettingsDisplayText(
                          candidate.displayName,
                          MAX_SETTINGS_DISPLAY_NAME_LENGTH,
                          unknownMemberLabel,
                        );
                        return (
                          <Pressable
                            key={candidate.userId}
                            accessibilityRole="button"
                            accessibilityLabel={t(
                              'meetings.detail.settings.readers.addCandidateA11y',
                              { name: safeCandidateName },
                            )}
                            accessibilityState={{
                              disabled,
                              busy: isAddingThis,
                            }}
                            disabled={disabled}
                            onPress={() =>
                              void handleAddReader(candidate.userId, safeCandidateName)
                            }
                            style={{
                              minHeight: 48,
                              paddingHorizontal: 12,
                              paddingVertical: 10,
                              borderRadius: 10,
                              borderWidth: 1,
                              borderColor: palette.border,
                              backgroundColor: palette.background,
                              flexDirection: 'row',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 8,
                              opacity: disabled ? 0.55 : 1,
                            }}
                          >
                            <Text
                              style={[
                                styles.body,
                                { color: palette.text, fontWeight: '500', flex: 1 },
                              ]}
                            >
                              {safeCandidateName}
                            </Text>
                            {isAddingThis ? (
                              <ActivityIndicator
                                color={palette.primary}
                                accessibilityLabel={t('meetings.detail.settings.readers.adding')}
                              />
                            ) : (
                              <Text
                                style={[
                                  styles.meta,
                                  { color: palette.primary, fontWeight: '600' },
                                ]}
                              >
                                {t('meetings.detail.settings.readers.addButton')}
                              </Text>
                            )}
                          </Pressable>
                        );
                      })}
                    </View>
                  )
                ) : null}
              </View>
            ) : null}

            {readersFeedback ? (
              <View
                accessibilityLiveRegion="polite"
                {...(readersFeedback.tone === 'danger' ? { accessibilityRole: 'alert' as const } : {})}
              >
                <Banner tone={readersFeedback.tone === 'danger' ? 'danger' : 'info'}>
                  <Body tone={readersFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                    {readersFeedback.text}
                  </Body>
                </Banner>
              </View>
            ) : null}
          </View>
        )}
      </View>

      {canDelete ? (
        <>
          <View style={{ height: 1, backgroundColor: palette.border }} />
          <View style={{ gap: 8 }}>
            <Text style={[styles.meta, { color: palette.danger, fontWeight: '700' }]}>
              {t('meetings.detail.settings.delete.heading')}
            </Text>
            <Body tone="muted">{t('meetings.detail.settings.delete.description')}</Body>
            <DangerButton
              label={
                deletingMeeting
                  ? t('meetings.detail.settings.delete.deleting')
                  : t('meetings.detail.settings.delete.button')
              }
              accessibilityLabel={t('meetings.detail.settings.delete.buttonA11y', {
                title: safeMeetingTitle,
              })}
              busy={deletingMeeting}
              disabled={actionsDisabled || anyBusy}
              onPress={handleConfirmDeleteMeeting}
            />
            {deleteFeedback ? (
              <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                <Banner tone="danger">
                  <Body tone="danger">{deleteFeedback.text}</Body>
                </Banner>
              </View>
            ) : null}
          </View>
        </>
      ) : null}
    </View>
  );
}
