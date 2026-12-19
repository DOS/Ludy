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

  const [addReaderOpen, setAddReaderOpen] = useState(false);
  const [addingReaderId, setAddingReaderId] = useState<string | null>(null);
  const [removingReaderId, setRemovingReaderId] = useState<string | null>(null);
  const [readersFeedback, setReadersFeedback] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);

  const [deletingMeeting, setDeletingMeeting] = useState(false);
  const [deleteFeedback, setDeleteFeedback] = useState<{ tone: 'danger'; text: string } | null>(null);

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const requestSeqRef = useRef(0);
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

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
    onMeetingNotFoundRef.current = onMeetingNotFound;
    onRefreshMeetingRef.current = onRefreshMeeting;
    onMeetingDeletedRef.current = onMeetingDeleted;
  }, [onScopeRevoked, onMeetingNotFound, onRefreshMeeting, onMeetingDeleted]);

  function resetInteractiveState() {
    requestSeqRef.current += 1;
    alertSeqRef.current += 1;
    actingRef.current = false;
    confirmAlertOpenRef.current = false;
    if (!mountedRef.current) return;
    setTemplatePickerOpen(false);
    setSavingTemplateKey(null);
    setTemplateSyncPending(false);
    setTemplateFeedback(null);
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
        resetInteractiveState();
      }
    });
  }, [serverUrl, orgSlug, userId, meetingId]);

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
      setTemplatePickerOpen(false);
    }
  }, [isReadOnly, canSwitchTemplate]);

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
    if (outcome.reason === 'rate-limited' && outcome.retryAfterSeconds) {
      return t('meetings.detail.error.rateLimitedWait', {
        seconds: String(outcome.retryAfterSeconds),
      });
    }
    return t(safeMeetingErrorKey(outcome.reason));
  }

  const orgTemplatesQueryKey = useMemo(
    () => ['meetings', 'org-templates', serverUrl, orgSlug, userId ?? ''] as const,
    [serverUrl, orgSlug, userId],
  );

  const orgTemplatesQuery = useQuery<MinutesTemplateView[], OrgTemplatesQueryError>({
    queryKey: orgTemplatesQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const outcome = await loadMeetingOrgTemplates(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { isRecorder, role },
      );

      const cur = session.state();
      const bound = session.boundUserId();
      const stillActive =
        !signal.aborted &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (bound === null || bound === userId) &&
        meetingsCache.epoch() === startEpoch;

      if (!stillActive) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          epoch: startEpoch,
        });
      }

      return outcome.value;
    },
    enabled: templatePickerOpen && canSwitchTemplate && !isReadOnly,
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
      onScopeRevokedRef.current();
    }
  }, [orgTemplatesQuery.isError, orgTemplatesQuery.error, serverUrl, orgSlug, userId]);

  const orgTemplates = orgTemplatesQuery.data ?? [];
  const activeTemplateInfo = resolveActiveMeetingTemplateLabel({
    summaryTemplate,
    minutesTemplate,
    translateBuiltIn: (code) => t(builtInSummaryTemplateLabelKey(code)),
  });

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
          onKernelError: (err) => void session.reportKernelError(err),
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
          onKernelError: (err) => void session.reportKernelError(err),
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

      setTemplateSyncPending(!refreshedOk);
      setTemplatePickerOpen(false);
      setTemplateFeedback({
        tone: refreshedOk ? 'info' : 'warn',
        text: t(
          refreshedOk
            ? 'meetings.detail.settings.template.updatedSuccess'
            : 'meetings.detail.settings.template.syncPending',
          { name: tpl.name },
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
          onKernelError: (err) => void session.reportKernelError(err),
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

      setAddReaderOpen(false);
      setReadersFeedback({
        tone: 'info',
        text: t('meetings.detail.settings.readers.addedSuccess', { name: displayName }),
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
          onKernelError: (err) => void session.reportKernelError(err),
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

      setReadersFeedback({
        tone: 'info',
        text: t('meetings.detail.settings.readers.removedSuccess', { name: entry.displayName }),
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
          onKernelError: (err) => void session.reportKernelError(err),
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

    try {
      Alert.alert(
        t('meetings.detail.settings.readers.removeConfirmTitle'),
        t('meetings.detail.settings.readers.removeConfirmBody', { name: entry.displayName }),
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
        t('meetings.detail.settings.delete.confirmBody', { title: meetingTitle }),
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

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <SectionHeading>{t('meetings.detail.settings.heading')}</SectionHeading>

      {isReadOnly && isRecorder && role !== 'viewer' ? (
        <Banner tone="warn">
          <Body tone="warning">{t('meetings.detail.settings.offlineNote')}</Body>
        </Banner>
      ) : null}

      <View style={{ gap: 8 }}>
        <View style={styles.row}>
          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
            {t('meetings.detail.settings.template.label')}
          </Text>
          <View style={styles.actionsRow}>
            <Badge label={activeTemplateInfo.label} tone="info" />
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
                name: activeTemplateInfo.label,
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
                          <ActivityIndicator color={palette.primary} />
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
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                    <ActivityIndicator
                      accessibilityLabel={t('meetings.detail.settings.template.loadingOrg')}
                    />
                    <Body tone="muted">{t('meetings.detail.settings.template.loadingOrg')}</Body>
                  </View>
                ) : orgTemplatesQuery.isError ? (
                  <View style={{ gap: 8 }}>
                    <Banner tone="danger">
                      <Body tone="danger">
                        {t('meetings.detail.settings.template.loadOrgError')}
                      </Body>
                    </Banner>
                    <SecondaryButton
                      label={t('meetings.prep.retry')}
                      disabled={isReadOnly || anyBusy}
                      onPress={() => {
                        if (actingRef.current || confirmAlertOpenRef.current || anyBusy || isReadOnly) {
                          return;
                        }
                        try {
                          void Promise.resolve(orgTemplatesQuery.refetch()).catch(() => undefined);
                        } catch {
                          // Ignore unexpected synchronous refetch failures.
                        }
                      }}
                    />
                  </View>
                ) : orgTemplates.length === 0 ? (
                  <Body tone="muted">{t('meetings.detail.settings.template.emptyOrg')}</Body>
                ) : (
                  <View style={{ gap: 8 }}>
                    {orgTemplates.map((tpl) => {
                      const isSavingThis = savingTemplateKey === `custom:${tpl.id}`;
                      const disabled = actionsDisabled || anyBusy;
                      return (
                        <Pressable
                          key={tpl.id}
                          accessibilityRole="button"
                          accessibilityLabel={t('meetings.detail.settings.template.selectA11y', {
                            name: tpl.name,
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
                              {tpl.name}
                            </Text>
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('meetings.detail.settings.template.sectionCount', {
                                count: String(tpl.sections.length),
                              })}
                            </Text>
                          </View>
                          {isSavingThis ? (
                            <ActivityIndicator color={palette.primary} />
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
                        {entry.displayName}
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
                          name: entry.displayName,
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
                        return (
                          <Pressable
                            key={candidate.userId}
                            accessibilityRole="button"
                            accessibilityLabel={t(
                              'meetings.detail.settings.readers.addCandidateA11y',
                              { name: candidate.displayName },
                            )}
                            accessibilityState={{
                              disabled,
                              busy: isAddingThis,
                            }}
                            disabled={disabled}
                            onPress={() =>
                              void handleAddReader(candidate.userId, candidate.displayName)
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
                              {candidate.displayName}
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
              <Banner tone={readersFeedback.tone === 'danger' ? 'danger' : 'info'}>
                <Body tone={readersFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                  {readersFeedback.text}
                </Body>
              </Banner>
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
                title: meetingTitle,
              })}
              busy={deletingMeeting}
              disabled={actionsDisabled || anyBusy}
              onPress={handleConfirmDeleteMeeting}
            />
            {deleteFeedback ? (
              <Banner tone="danger">
                <Body tone="danger">{deleteFeedback.text}</Body>
              </Banner>
            ) : null}
          </View>
        </>
      ) : null}
    </View>
  );
}
