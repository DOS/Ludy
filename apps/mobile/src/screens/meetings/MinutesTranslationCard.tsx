// SPDX-License-Identifier: AGPL-3.0-only
// Published Bilingual Minutes & Private Machine Translation card (issue #9775, Refs #4889, Slice 3x):
// - Published Bilingual Minutes (`meetings.minutesVersion.get`, 100% AI-off): lets any non-viewer
//   reader switch between original and published bilingual versions, 1-tap Copy/Share sanitized plain
//   text (zero raw UUIDs), and open Web fallback for `.docx` export.
// - Recorder Bilingual Publishing (translation source + `meetings.minutesVersion.{publish,unpublish}`,
//   100% AI-off): opens `MinutesVersionPublishModal` or unpublishes with confirmation.
// - Private Machine Translation (member translation status/get/translate RPCs): read-only stored
//   translations work with AI off; opt-in Vy translation shows "Bản dịch máy" taint badge, stale
//   warning, and per-segment warn/refused badges.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Text, View } from 'react-native';
import type { SharePort } from '../../platform/share.ts';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  DangerButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  loadMeetingMinutesVersions,
  loadMeetingTranslations,
  loadMeetingTranslationStatus,
  runMeetingTranslation,
  unpublishMeetingMinutesVersion,
  type MeetingActionFailureReason,
} from './actions.ts';
import { MinutesVersionPublishModal } from './MinutesVersionPublishModal.tsx';
import {
  canManageMinutesVersions,
  canTranslateStage,
  canViewMinutesVersions,
  defaultTranslationTargetFor,
  formatAskEstimateCost,
  formatPublishedMinutesVersionForShare,
  safeMeetingErrorKey,
  translationCodeLabelKey,
  translationLanguageNameKey,
  translationRunErrorCodeKey,
  type MeetingMinutesVersions,
  type MeetingResults,
  type MeetingTranslations,
  type MinutesVersion,
  type TranslationSegment,
  type TranslationStage,
  type TranslationStatus,
  type TranslationTarget,
  type TranslationView,
} from './model.ts';

interface MinutesTranslationCardProps {
  meetingId: string;
  meetingTitle: string;
  meetingLanguage: 'vi' | 'en';
  meetingPlace: string | null;
  heldAtLabel: string | null;
  results: MeetingResults | null | undefined;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  isRecorder: boolean;
  hasPublishedMinutes: boolean;
  hasDraftMinutes: boolean;
  resultsRestricted: boolean;
  locale: Locale;
  aiEnabled: boolean;
  isReadOnly: boolean;
  hasLiveDetail: boolean;
  accessRevoked: boolean;
  sharePort: SharePort;
  onOpenWeb: () => void;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
};

const EMPTY_VERSIONS: readonly MinutesVersion[] = [];
const EMPTY_TRANSLATIONS: readonly TranslationView[] = [];

function formatNumberForLocale(value: number, locale: Locale): string {
  try {
    return new Intl.NumberFormat(locale === 'vi' ? 'vi-VN' : 'en-US').format(value);
  } catch {
    return String(value);
  }
}

function formatTranslationActionError(outcome: {
  reason: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
}): string {
  if (
    (outcome.reason === 'rate-limited' || outcome.reason === 'summary-busy') &&
    outcome.retryAfterSeconds
  ) {
    return t('meetings.detail.error.rateLimitedWait', {
      seconds: String(outcome.retryAfterSeconds),
    });
  }
  if (outcome.reason === 'summary-busy') {
    return t('meetings.detail.translation.error.busy');
  }
  return t(safeMeetingErrorKey(outcome.reason));
}

function resolveOriginalSegmentsForStage(
  results: MeetingResults | null | undefined,
  stage: TranslationStage,
): { summary: string; decisions: string[]; items: Array<{ id: string; title: string }> } {
  const view = stage === 'published' ? results?.published : results?.draft;
  const items = (results?.items ?? [])
    .filter((item) => item.stage === stage && item.title.trim() !== '')
    .map((item) => ({ id: item.id, title: item.title }));
  return {
    summary: view?.summary ?? '',
    decisions: view?.decisions ?? [],
    items,
  };
}

function PublishedVersionDisplay(props: { version: MinutesVersion }) {
  const palette = usePalette();
  const byKey = useMemo(
    () => new Map(props.version.segments.map((s) => [s.key, s.text])),
    [props.version.segments],
  );

  const summary = byKey.get('summary');
  const decisions = useMemo(() => {
    const out: string[] = [];
    for (const seg of props.version.segments) {
      if (seg.key.startsWith('decision:') && seg.text.trim() !== '') {
        out.push(seg.text);
      }
    }
    return out;
  }, [props.version.segments]);

  const items = useMemo(() => {
    const out: Array<{ key: string; text: string }> = [];
    for (const seg of props.version.segments) {
      if (seg.key.startsWith('item:') && seg.text.trim() !== '') {
        out.push({ key: seg.key, text: seg.text });
      }
    }
    return out;
  }, [props.version.segments]);

  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: palette.border,
        borderRadius: 10,
        padding: 10,
        backgroundColor: palette.background,
        gap: 8,
      }}
    >
      {summary ? (
        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {t('meetings.detail.summaryTitle')}
          </Text>
          <Body>{summary}</Body>
        </View>
      ) : null}
      {decisions.length > 0 ? (
        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {t('meetings.detail.decisionsTitle')}
          </Text>
          {decisions.map((decision, idx) => (
            <Body key={`mv-dec-${idx}`}>{`- ${decision}`}</Body>
          ))}
        </View>
      ) : null}
      {items.length > 0 ? (
        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {t('meetings.detail.actionItemsTitle', { count: String(items.length) })}
          </Text>
          {items.map((entry) => (
            <Body key={entry.key}>{`- ${entry.text}`}</Body>
          ))}
        </View>
      ) : null}
      <Body tone="muted">{t('meetings.detail.minutesVersion.publishedNote')}</Body>
    </View>
  );
}

function PrivateTranslationDisplay(props: {
  translation: TranslationView;
  original: { summary: string; decisions: string[]; items: Array<{ id: string; title: string }> };
}) {
  const palette = usePalette();
  const byKey = useMemo(
    () => new Map<string, TranslationSegment>(props.translation.segments.map((s) => [s.key, s])),
    [props.translation.segments],
  );

  function renderSegmentLine(segKey: string, originalText: string, prefix = '') {
    const seg = byKey.get(segKey);
    if (!seg) return null;
    if (seg.state === 'refused') {
      return (
        <View key={segKey} style={{ gap: 4 }}>
          <Body>{`${prefix}${originalText}`}</Body>
          <View style={styles.actionsRow}>
            <Badge label={t('meetings.detail.translation.refusedOriginal')} tone="warn" />
            {seg.codes.map((code) => (
              <Badge key={code} label={t(translationCodeLabelKey(code))} tone="warn" />
            ))}
          </View>
        </View>
      );
    }
    return (
      <View key={segKey} style={{ gap: 4 }}>
        <Body>{`${prefix}${seg.text}`}</Body>
        {seg.state === 'warn' || seg.codes.length > 0 ? (
          <View style={styles.actionsRow}>
            {seg.codes.map((code) => (
              <Badge key={code} label={t(translationCodeLabelKey(code))} tone="warn" />
            ))}
          </View>
        ) : null}
      </View>
    );
  }

  const summaryNode = props.original.summary.trim()
    ? renderSegmentLine('summary', props.original.summary)
    : null;
  const decisionNodes = props.original.decisions
    .map((d, i) => renderSegmentLine(`decision:${i}`, d, '- '))
    .filter((n): n is NonNullable<typeof n> => n !== null);
  const itemNodes = props.original.items
    .map((it) => renderSegmentLine(`item:${it.id}`, it.title, '- '))
    .filter((n): n is NonNullable<typeof n> => n !== null);

  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: palette.border,
        borderRadius: 10,
        padding: 10,
        backgroundColor: palette.background,
        gap: 8,
      }}
    >
      <View style={styles.actionsRow}>
        <Badge label={t('meetings.detail.translation.machineBadge')} tone="warn" />
        <Badge label={t(translationLanguageNameKey(props.translation.to))} tone="info" />
      </View>
      {props.translation.stale ? (
        <Banner tone="warn">
          <Body tone="warning">{t('meetings.detail.translation.staleNotice')}</Body>
        </Banner>
      ) : null}
      {summaryNode ? (
        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {t('meetings.detail.summaryTitle')}
          </Text>
          {summaryNode}
        </View>
      ) : null}
      {decisionNodes.length > 0 ? (
        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {t('meetings.detail.decisionsTitle')}
          </Text>
          {decisionNodes}
        </View>
      ) : null}
      {itemNodes.length > 0 ? (
        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {t('meetings.detail.actionItemsTitle', { count: String(itemNodes.length) })}
          </Text>
          {itemNodes}
        </View>
      ) : null}
      <Body tone="muted">{t('meetings.detail.translation.privateNote')}</Body>
    </View>
  );
}

export function MinutesTranslationCard(props: MinutesTranslationCardProps) {
  const {
    meetingId,
    meetingTitle,
    meetingLanguage,
    meetingPlace,
    heldAtLabel,
    results,
    serverUrl,
    orgSlug,
    userId,
    role,
    isRecorder,
    hasPublishedMinutes,
    hasDraftMinutes,
    resultsRestricted,
    locale,
    aiEnabled,
    isReadOnly,
    hasLiveDetail,
    accessRevoked,
    sharePort,
    onOpenWeb,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;

  const defaultStage: TranslationStage = hasPublishedMinutes ? 'published' : 'draft';
  const [selectedStage, setSelectedStage] = useState<TranslationStage>(defaultStage);
  const [pickedTarget, setPickedTarget] = useState<TranslationTarget | undefined>(undefined);
  const [activeVersionLang, setActiveVersionLang] = useState<TranslationTarget | null>(null);
  const [publishModalOpen, setPublishModalOpen] = useState(false);
  const [translatePending, setTranslatePending] = useState(false);
  const [translateError, setTranslateError] = useState<string | null>(null);
  const [unpublishPendingLang, setUnpublishPendingLang] = useState<TranslationTarget | null>(null);
  const [versionNotice, setVersionNotice] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);
  const [shareBusyMode, setShareBusyMode] = useState<'copy' | 'share' | null>(null);
  const [shareFeedback, setShareFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);
  const [runIdsByLanguage, setRunIdsByLanguage] = useState<Record<string, string>>({});

  const mountedRef = useRef(true);
  const translateActingRef = useRef(false);
  const translateSeqRef = useRef(0);
  const unpublishActingRef = useRef(false);
  const unpublishSeqRef = useRef(0);
  const shareActingRef = useRef(false);
  const shareSeqRef = useRef(0);
  const scopeRef = useRef(currentScope);
  const hasPublishedMinutesRef = useRef(hasPublishedMinutes);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
  }, [onScopeRevoked]);

  useEffect(() => {
    onMeetingNotFoundRef.current = onMeetingNotFound;
  }, [onMeetingNotFound]);

  useEffect(() => {
    hasPublishedMinutesRef.current = hasPublishedMinutes;
  }, [hasPublishedMinutes]);

  useEffect(() => {
    scopeRef.current = currentScope;
    translateActingRef.current = false;
    translateSeqRef.current += 1;
    unpublishActingRef.current = false;
    unpublishSeqRef.current += 1;
    shareActingRef.current = false;
    shareSeqRef.current += 1;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    setSelectedStage(hasPublishedMinutesRef.current ? 'published' : 'draft');
    setPickedTarget(undefined);
    setActiveVersionLang(null);
    setPublishModalOpen(false);
    setTranslatePending(false);
    setTranslateError(null);
    setUnpublishPendingLang(null);
    setVersionNotice(null);
    setShareBusyMode(null);
    setShareFeedback(null);
    setRunIdsByLanguage({});
  }, [currentScope]);

  useEffect(() => {
    if (!hasPublishedMinutes) {
      setPublishModalOpen(false);
    } else {
      setSelectedStage('published');
    }
  }, [hasPublishedMinutes]);

  const effectiveStage: TranslationStage =
    isRecorder && hasDraftMinutes && selectedStage === 'draft'
      ? 'draft'
      : hasPublishedMinutes
        ? 'published'
        : 'draft';

  useEffect(() => {
    if (!aiEnabled) {
      translateActingRef.current = false;
      translateSeqRef.current += 1;
      setTranslatePending(false);
      setTranslateError(null);
    }
  }, [aiEnabled]);

  useEffect(() => {
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const sameOnlineTenant =
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (bound === null || bound === userId);
      if (!sameOnlineTenant && mountedRef.current) {
        translateActingRef.current = false;
        translateSeqRef.current += 1;
        unpublishActingRef.current = false;
        unpublishSeqRef.current += 1;
        shareActingRef.current = false;
        shareSeqRef.current += 1;
        setTranslatePending(false);
        setUnpublishPendingLang(null);
        setShareBusyMode(null);
        setShareFeedback(null);
        setPublishModalOpen(false);
      }
    });
  }, [serverUrl, orgSlug, userId]);

  function isSameTenantEpoch(startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      (bound === null || bound === userId)
    );
  }

  function isSameOnlineTenantEpoch(startEpoch: number): boolean {
    const cur = session.state();
    return isSameTenantEpoch(startEpoch) && cur.status === 'active' && !cur.readOnly;
  }

  const canViewVersions = canViewMinutesVersions({
    role,
    hasPublishedMinutes,
    resultsRestricted,
    accessRevoked,
  });
  const canManageVersions = canManageMinutesVersions({
    isRecorder,
    role,
    hasPublishedMinutes,
    resultsRestricted,
    isReadOnly,
    accessRevoked,
  });
  const canManageVersionsRef = useRef(canManageVersions);
  useEffect(() => {
    canManageVersionsRef.current = canManageVersions;
  }, [canManageVersions]);
  const canTranslateCurrentStage = canTranslateStage({
    stage: effectiveStage,
    isRecorder,
    role,
    accessRevoked,
  }) && (effectiveStage === 'published' ? hasPublishedMinutes : hasDraftMinutes);

  const versionsQueryKey = useMemo(
    () => ['meetings', 'minutes-versions', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );
  const translationsQueryKey = useMemo(
    () => ['meetings', 'translations', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );
  const statusQueryKey = useMemo(
    () =>
      [
        'meetings',
        'translation-status',
        serverUrl,
        orgSlug,
        userId ?? '',
        meetingId,
        effectiveStage,
        pickedTarget ?? '',
      ] as const,
    [serverUrl, orgSlug, userId, meetingId, effectiveStage, pickedTarget],
  );

  // Sensitive read (`minutesVersion.get`): works 100% with AI off; never refetches on window focus.
  const versionsQuery = useQuery<MeetingMinutesVersions, QueryReasonError>({
    queryKey: versionsQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = currentScope;
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !isSameTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      if (isReadOnly || !isSameOnlineTenantEpoch(startEpoch)) {
        const offlineErr: QueryReasonError = new Error('offline');
        offlineErr.reason = 'offline';
        offlineErr.retryAfterSeconds = null;
        throw offlineErr;
      }
      const outcome = await loadMeetingMinutesVersions(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              !signal.aborted &&
              mountedRef.current &&
              scopeRef.current === activeScope &&
              isSameOnlineTenantEpoch(startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          role,
          hasPublishedMinutes,
          resultsRestricted,
          accessRevoked,
        },
      );
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !isSameTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      if (!outcome.ok && outcome.reason === 'offline') {
        const offlineErr: QueryReasonError = new Error('offline');
        offlineErr.reason = 'offline';
        offlineErr.retryAfterSeconds = null;
        throw offlineErr;
      }
      if (!isSameOnlineTenantEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        const err: QueryReasonError = new Error(outcome.reason);
        err.reason = outcome.reason;
        err.retryAfterSeconds = outcome.retryAfterSeconds ?? null;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          revokedErrRef.current = err;
          onScopeRevokedRef.current();
        } else if (outcome.reason === 'not-found') {
          notFoundErrRef.current = err;
          onMeetingNotFoundRef.current();
        }
        throw err;
      }
      return outcome.value;
    },
    enabled: canViewVersions && hasLiveDetail && !isReadOnly,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });

  // Sensitive read (`translation.get`): works read-only even when AI is off.
  const translationsQuery = useQuery<MeetingTranslations, QueryReasonError>({
    queryKey: translationsQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = currentScope;
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !isSameTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      if (isReadOnly || !isSameOnlineTenantEpoch(startEpoch)) {
        const offlineErr: QueryReasonError = new Error('offline');
        offlineErr.reason = 'offline';
        offlineErr.retryAfterSeconds = null;
        throw offlineErr;
      }
      const outcome = await loadMeetingTranslations(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              !signal.aborted &&
              mountedRef.current &&
              scopeRef.current === activeScope &&
              isSameOnlineTenantEpoch(startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          role,
          accessRevoked,
        },
      );
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !isSameTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      if (!outcome.ok && outcome.reason === 'offline') {
        const offlineErr: QueryReasonError = new Error('offline');
        offlineErr.reason = 'offline';
        offlineErr.retryAfterSeconds = null;
        throw offlineErr;
      }
      if (!isSameOnlineTenantEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        const err: QueryReasonError = new Error(outcome.reason);
        err.reason = outcome.reason;
        err.retryAfterSeconds = outcome.retryAfterSeconds ?? null;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          revokedErrRef.current = err;
          onScopeRevokedRef.current();
        } else if (outcome.reason === 'not-found') {
          notFoundErrRef.current = err;
          onMeetingNotFoundRef.current();
        }
        throw err;
      }
      return outcome.value;
    },
    enabled:
      role !== 'viewer' &&
      !resultsRestricted &&
      !accessRevoked &&
      (hasPublishedMinutes || (isRecorder && hasDraftMinutes)) &&
      hasLiveDetail &&
      !isReadOnly,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });

  const statusQuery = useQuery<TranslationStatus, QueryReasonError>({
    queryKey: statusQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = currentScope;
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !isSameTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      if (isReadOnly || !isSameOnlineTenantEpoch(startEpoch)) {
        const offlineErr: QueryReasonError = new Error('offline');
        offlineErr.reason = 'offline';
        offlineErr.retryAfterSeconds = null;
        throw offlineErr;
      }
      const outcome = await loadMeetingTranslationStatus(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              !signal.aborted &&
              mountedRef.current &&
              scopeRef.current === activeScope &&
              isSameOnlineTenantEpoch(startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          stage: effectiveStage,
          to: pickedTarget,
          meetingLanguage,
          role,
          isRecorder,
          aiEnabled,
          accessRevoked,
        },
      );
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !isSameTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      if (!outcome.ok && outcome.reason === 'offline') {
        const offlineErr: QueryReasonError = new Error('offline');
        offlineErr.reason = 'offline';
        offlineErr.retryAfterSeconds = null;
        throw offlineErr;
      }
      if (!isSameOnlineTenantEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        const err: QueryReasonError = new Error(outcome.reason);
        err.reason = outcome.reason;
        err.retryAfterSeconds = outcome.retryAfterSeconds ?? null;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          revokedErrRef.current = err;
          onScopeRevokedRef.current();
        } else if (outcome.reason === 'not-found') {
          notFoundErrRef.current = err;
          onMeetingNotFoundRef.current();
        }
        throw err;
      }
      return outcome.value;
    },
    enabled: canTranslateCurrentStage && !resultsRestricted && hasLiveDetail && !isReadOnly,
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    if (!mountedRef.current) return;
    for (const err of [versionsQuery.error, translationsQuery.error, statusQuery.error]) {
      if (!err) continue;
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
    }
  }, [versionsQuery.error, translationsQuery.error, statusQuery.error]);

  const publishedVersions = versionsQuery.data?.versions ?? EMPTY_VERSIONS;
  const originalLang: 'vi' | 'en' = versionsQuery.data?.from ?? statusQuery.data?.from ?? meetingLanguage;
  const defaultOther = defaultTranslationTargetFor(originalLang);
  const allTranslations = translationsQuery.data?.translations ?? EMPTY_TRANSLATIONS;
  const freshPublishedTranslations = useMemo(
    () => allTranslations.filter((tr) => tr.stage === 'published' && !tr.stale),
    [allTranslations],
  );

  const offeredTargets = useMemo<TranslationTarget[]>(() => {
    const out: TranslationTarget[] = [];
    for (const lang of [
      ...(statusQuery.data?.targets ?? []),
      ...allTranslations.filter((tr) => tr.stage === effectiveStage).map((tr) => tr.to),
      defaultOther,
    ]) {
      if (lang !== originalLang && !out.includes(lang)) out.push(lang);
    }
    return out;
  }, [statusQuery.data?.targets, allTranslations, effectiveStage, defaultOther, originalLang]);

  const publishableTargets = useMemo<TranslationTarget[]>(() => {
    const out: TranslationTarget[] = [];
    for (const lang of [
      ...freshPublishedTranslations.map((tr) => tr.to),
      ...publishedVersions.map((ver) => ver.language),
      ...(statusQuery.data?.targets ?? []),
      defaultOther,
    ]) {
      if (lang !== originalLang && !out.includes(lang)) out.push(lang);
    }
    return out;
  }, [freshPublishedTranslations, publishedVersions, statusQuery.data?.targets, defaultOther, originalLang]);

  const shownTarget: TranslationTarget =
    (pickedTarget && offeredTargets.includes(pickedTarget) ? pickedTarget : undefined) ??
    statusQuery.data?.to ??
    offeredTargets[0] ??
    defaultOther;

  const activeTranslation = useMemo(
    () =>
      allTranslations.find((tr) => tr.stage === effectiveStage && tr.to === shownTarget) ?? null,
    [allTranslations, effectiveStage, shownTarget],
  );

  const activePublishedVersion = useMemo(
    () =>
      activeVersionLang === null
        ? null
        : (publishedVersions.find((ver) => ver.language === activeVersionLang) ?? null),
    [activeVersionLang, publishedVersions],
  );

  const sharedForShownTarget = useMemo(
    () =>
      effectiveStage === 'published'
        ? (publishedVersions.find((ver) => ver.language === shownTarget) ?? null)
        : null,
    [effectiveStage, publishedVersions, shownTarget],
  );

  const originalForStage = useMemo(
    () => resolveOriginalSegmentsForStage(results, effectiveStage),
    [results, effectiveStage],
  );

  async function handleTranslate() {
    if (
      !canTranslateCurrentStage ||
      !aiEnabled ||
      isReadOnly ||
      translatePending ||
      translateActingRef.current
    ) {
      return;
    }

    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    const seq = ++translateSeqRef.current;
    translateActingRef.current = true;
    setTranslatePending(true);
    setTranslateError(null);

    try {
      const outcome = await runMeetingTranslation(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              mountedRef.current &&
              scopeRef.current === activeScope &&
              translateSeqRef.current === seq &&
              isSameOnlineTenantEpoch(startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          stage: effectiveStage,
          to: shownTarget,
          role,
          isRecorder,
          aiEnabled,
          accessRevoked,
        },
      );

      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        translateSeqRef.current !== seq
      ) {
        return;
      }
      if (!isSameOnlineTenantEpoch(startEpoch)) return;

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          onMeetingNotFoundRef.current();
          return;
        }
        setTranslateError(formatTranslationActionError(outcome));
        return;
      }

      if (outcome.value.state === 'failed') {
        setTranslateError(t(translationRunErrorCodeKey(outcome.value.errorCode)));
        return;
      }

      if (outcome.value.runId && effectiveStage === 'published') {
        const nextRunId = outcome.value.runId;
        setRunIdsByLanguage((prev) => ({ ...prev, [shownTarget]: nextRunId }));
      }

      await Promise.all([
        qc.invalidateQueries({ queryKey: translationsQueryKey, exact: true }),
        qc.invalidateQueries({ queryKey: statusQueryKey, exact: true }),
      ]);
    } finally {
      if (scopeRef.current === activeScope && translateSeqRef.current === seq) {
        translateActingRef.current = false;
        if (mountedRef.current) {
          setTranslatePending(false);
        }
      }
    }
  }

  function handleConfirmUnpublish(language: TranslationTarget) {
    if (!canManageVersions || unpublishPendingLang !== null || unpublishActingRef.current) return;
    const activeScope = currentScope;
    const startEpoch = meetingsCache.epoch();
    const confirmSeq = unpublishSeqRef.current;
    const langName = t(translationLanguageNameKey(language));
    Alert.alert(
      t('meetings.detail.minutesVersion.unpublishConfirmTitle', { language: langName }),
      t('meetings.detail.minutesVersion.unpublishConfirmBody', { language: langName }),
      [
        { text: t('meetings.detail.minutesVersion.unpublishCancel'), style: 'cancel' },
        {
          text: t('meetings.detail.minutesVersion.unpublishConfirmAction'),
          style: 'destructive',
          onPress: () => {
            if (
              !mountedRef.current ||
              !canManageVersionsRef.current ||
              scopeRef.current !== activeScope ||
              unpublishSeqRef.current !== confirmSeq ||
              !isSameOnlineTenantEpoch(startEpoch)
            ) {
              return;
            }
            void handleExecuteUnpublish(language, activeScope, startEpoch);
          },
        },
      ],
    );
  }

  async function handleExecuteUnpublish(
    language: TranslationTarget,
    expectedScope: string,
    expectedEpoch: number,
  ) {
    if (
      !canManageVersionsRef.current ||
      unpublishActingRef.current ||
      !mountedRef.current ||
      scopeRef.current !== expectedScope ||
      !isSameOnlineTenantEpoch(expectedEpoch)
    ) {
      return;
    }
    const startEpoch = expectedEpoch;
    const activeScope = expectedScope;
    const seq = ++unpublishSeqRef.current;
    unpublishActingRef.current = true;
    setUnpublishPendingLang(language);
    setVersionNotice(null);

    try {
      const outcome = await unpublishMeetingMinutesVersion(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              mountedRef.current &&
              scopeRef.current === activeScope &&
              unpublishSeqRef.current === seq &&
              isSameOnlineTenantEpoch(startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          language,
          confirmed: true,
          role,
          isRecorder,
          accessRevoked,
        },
      );
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        unpublishSeqRef.current !== seq
      ) {
        return;
      }
      if (!isSameOnlineTenantEpoch(startEpoch)) return;

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          onMeetingNotFoundRef.current();
          return;
        }
        setVersionNotice({ tone: 'danger', text: formatTranslationActionError(outcome) });
        return;
      }

      setActiveVersionLang((prev) => (prev === language ? null : prev));
      setVersionNotice({
        tone: 'info',
        text: t('meetings.detail.minutesVersion.unpublishedSuccess', {
          language: t(translationLanguageNameKey(language)),
        }),
      });
      await Promise.all([
        qc.invalidateQueries({ queryKey: versionsQueryKey, exact: true }),
        qc.invalidateQueries({
          queryKey: ['meetings', 'followup-draft', serverUrl, orgSlug, userId ?? '', meetingId],
        }),
      ]);
    } finally {
      if (scopeRef.current === activeScope && unpublishSeqRef.current === seq) {
        unpublishActingRef.current = false;
        if (mountedRef.current) {
          setUnpublishPendingLang(null);
        }
      }
    }
  }

  async function handleCopyOrShareVersion(mode: 'copy' | 'share') {
    if (!activePublishedVersion || shareActingRef.current) return;
    const publishedItems = (results?.items ?? []).filter((item) => item.stage === 'published');
    const text = formatPublishedMinutesVersionForShare({
      title: meetingTitle,
      heldAtLabel,
      place: meetingPlace,
      version: activePublishedVersion,
      publishedItems,
      locale,
    });
    if (!text) return;

    const activeScope = currentScope;
    const seq = ++shareSeqRef.current;
    shareActingRef.current = true;
    setShareBusyMode(mode);
    setShareFeedback(null);

    try {
      if (mode === 'copy') {
        const ok = await sharePort.copyText(text);
        if (
          !mountedRef.current ||
          scopeRef.current !== activeScope ||
          shareSeqRef.current !== seq
        ) {
          return;
        }
        setShareFeedback(
          ok
            ? { tone: 'info', text: t('meetings.detail.minutesVersion.copied') }
            : { tone: 'danger', text: t('meetings.detail.minutesVersion.shareUnavailable') },
        );
        return;
      }
      const res = await sharePort.shareText({
        title: meetingTitle,
        message: text,
      });
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        shareSeqRef.current !== seq
      ) {
        return;
      }
      if (res === 'shared') {
        setShareFeedback({ tone: 'info', text: t('meetings.detail.minutesVersion.shared') });
      } else if (res === 'unavailable') {
        setShareFeedback({
          tone: 'danger',
          text: t('meetings.detail.minutesVersion.shareUnavailable'),
        });
      }
    } catch {
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        shareSeqRef.current !== seq
      ) {
        return;
      }
      setShareFeedback({
        tone: 'danger',
        text: t('meetings.detail.minutesVersion.shareUnavailable'),
      });
    } finally {
      if (scopeRef.current === activeScope && shareSeqRef.current === seq) {
        shareActingRef.current = false;
        if (mountedRef.current) {
          setShareBusyMode(null);
        }
      }
    }
  }

  if (
    role === 'viewer' ||
    resultsRestricted ||
    accessRevoked ||
    (!hasPublishedMinutes && !(isRecorder && hasDraftMinutes))
  ) {
    return null;
  }

  const estimateCost = statusQuery.data?.estimate?.cost
    ? formatAskEstimateCost(statusQuery.data.estimate.cost, locale)
    : null;
  const estimateTokens = statusQuery.data?.estimate
    ? statusQuery.data.estimate.inputTokens + statusQuery.data.estimate.outputTokens
    : null;
  const translateEnabled = Boolean(
    aiEnabled && !isReadOnly && statusQuery.data?.enabled === true && canTranslateCurrentStage,
  );

  const modalInitialLanguage: TranslationTarget =
    publishableTargets.includes(shownTarget)
      ? shownTarget
      : (publishableTargets[0] ?? defaultOther);

  const publishButtonLabel = (() => {
    const hasFresh = freshPublishedTranslations.some((tr) => tr.to === modalInitialLanguage);
    const hasPub = publishedVersions.some((ver) => ver.language === modalInitialLanguage);
    if (hasFresh) {
      return hasPub
        ? t('meetings.detail.minutesVersion.replaceButton')
        : t('meetings.detail.minutesVersion.publishButton');
    }
    return hasPub
      ? t('meetings.detail.minutesVersion.editPublishedButton')
      : t('meetings.detail.minutesVersion.writeManualButton');
  })();

  return (
    <View style={{ gap: 12 }}>
      {canViewVersions && (publishedVersions.length > 0 || canManageVersions || versionsQuery.isError) ? (
        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
          ]}
        >
          <SectionHeading>{t('meetings.detail.minutesVersion.title')}</SectionHeading>

          {versionsQuery.isError ? (
            <View style={{ gap: 8 }}>
              <Banner tone="danger">
                <Body tone="danger">
                  {formatTranslationActionError({
                    reason: versionsQuery.error.reason ?? 'refused',
                    retryAfterSeconds: versionsQuery.error.retryAfterSeconds,
                  })}
                </Body>
              </Banner>
              <View style={{ alignSelf: 'flex-start' }}>
                <SecondaryButton
                  label={t('meetings.prep.retry')}
                  busy={versionsQuery.isFetching}
                  disabled={versionsQuery.isFetching}
                  onPress={() => void versionsQuery.refetch()}
                />
              </View>
            </View>
          ) : null}

          {publishedVersions.length > 0 ? (
            <View style={{ gap: 8 }}>
              <View
                accessibilityLabel={t('meetings.detail.minutesVersion.switchLabel')}
                style={styles.actionsRow}
              >
                <ChoiceChip
                  label={t('meetings.detail.minutesVersion.original', {
                    language: t(translationLanguageNameKey(originalLang)),
                  })}
                  selected={activePublishedVersion === null}
                  onPress={() => {
                    setActiveVersionLang(null);
                    setShareFeedback(null);
                  }}
                />
                {publishedVersions.map((ver) => (
                  <ChoiceChip
                    key={ver.language}
                    label={t(translationLanguageNameKey(ver.language))}
                    selected={activePublishedVersion?.language === ver.language}
                    onPress={() => {
                      setActiveVersionLang(ver.language);
                      setShareFeedback(null);
                    }}
                  />
                ))}
              </View>

              {activePublishedVersion ? (
                <View style={{ gap: 8 }}>
                  <PublishedVersionDisplay version={activePublishedVersion} />
                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={t('meetings.detail.minutesVersion.copyButton')}
                      busy={shareBusyMode === 'copy'}
                      disabled={shareBusyMode !== null}
                      onPress={() => void handleCopyOrShareVersion('copy')}
                    />
                    <SecondaryButton
                      label={t('meetings.detail.minutesVersion.shareButton')}
                      busy={shareBusyMode === 'share'}
                      disabled={shareBusyMode !== null}
                      onPress={() => void handleCopyOrShareVersion('share')}
                    />
                    <SecondaryButton
                      label={t('meetings.detail.minutesVersion.docxWebButton')}
                      onPress={onOpenWeb}
                    />
                  </View>
                  <Body tone="muted">{t('meetings.detail.minutesVersion.docxWebHint')}</Body>
                  {shareFeedback ? (
                    <Banner tone={shareFeedback.tone === 'danger' ? 'danger' : 'info'}>
                      <Body tone={shareFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                        {shareFeedback.text}
                      </Body>
                    </Banner>
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : null}

          {versionNotice ? (
            <Banner tone={versionNotice.tone === 'danger' ? 'danger' : 'info'}>
              <Body tone={versionNotice.tone === 'danger' ? 'danger' : 'normal'}>
                {versionNotice.text}
              </Body>
            </Banner>
          ) : null}

          {canManageVersions ? (
            <View style={{ gap: 8 }}>
              <View style={styles.actionsRow}>
                <PrimaryButton
                  label={publishButtonLabel}
                  disabled={isReadOnly || unpublishPendingLang !== null}
                  onPress={() => {
                    setVersionNotice(null);
                    setPublishModalOpen(true);
                  }}
                />
                {publishedVersions.map((ver) => (
                  <DangerButton
                    key={`unpub-${ver.language}`}
                    label={t('meetings.detail.minutesVersion.unpublishButton', {
                      language: t(translationLanguageNameKey(ver.language)),
                    })}
                    busy={unpublishPendingLang === ver.language}
                    disabled={isReadOnly || unpublishPendingLang !== null}
                    onPress={() => handleConfirmUnpublish(ver.language)}
                  />
                ))}
              </View>
            </View>
          ) : null}
        </View>
      ) : null}

      <View
        style={[
          styles.card,
          { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
        ]}
      >
        <SectionHeading>{t('meetings.detail.translation.title')}</SectionHeading>

        {isRecorder && hasPublishedMinutes && hasDraftMinutes ? (
          <View style={{ gap: 6 }}>
            <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
              {t('meetings.detail.translation.stageLabel')}
            </Text>
            <View style={styles.actionsRow}>
              <ChoiceChip
                label={t('meetings.detail.translation.stagePublished')}
                selected={effectiveStage === 'published'}
                disabled={translatePending}
                onPress={() => {
                  setSelectedStage('published');
                  setTranslateError(null);
                }}
              />
              <ChoiceChip
                label={t('meetings.detail.translation.stageDraft')}
                selected={effectiveStage === 'draft'}
                disabled={translatePending}
                onPress={() => {
                  setSelectedStage('draft');
                  setTranslateError(null);
                }}
              />
            </View>
          </View>
        ) : null}

        {offeredTargets.length > 1 ? (
          <View style={{ gap: 6 }}>
            <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
              {t('meetings.detail.translation.targetLabel')}
            </Text>
            <View style={styles.actionsRow}>
              {offeredTargets.map((lang) => (
                <ChoiceChip
                  key={lang}
                  label={t(translationLanguageNameKey(lang))}
                  selected={shownTarget === lang}
                  disabled={translatePending}
                  onPress={() => {
                    setPickedTarget(lang);
                    setTranslateError(null);
                  }}
                />
              ))}
            </View>
          </View>
        ) : null}

        {isReadOnly ? (
          <Banner tone="info">
            <Body tone="muted">{t('meetings.detail.translation.blocked.offline')}</Body>
          </Banner>
        ) : translationsQuery.isPending ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <ActivityIndicator accessibilityLabel={t('meetings.detail.translation.loading')} />
            <Body tone="muted">{t('meetings.detail.translation.loading')}</Body>
          </View>
        ) : translationsQuery.isError ? (
          <View style={{ gap: 8 }}>
            <Banner tone="danger">
              <Body tone="danger">
                {formatTranslationActionError({
                  reason: translationsQuery.error.reason ?? 'refused',
                  retryAfterSeconds: translationsQuery.error.retryAfterSeconds,
                })}
              </Body>
            </Banner>
            <View style={{ alignSelf: 'flex-start' }}>
              <SecondaryButton
                label={t('meetings.prep.retry')}
                busy={translationsQuery.isFetching}
                disabled={translationsQuery.isFetching}
                onPress={() => void translationsQuery.refetch()}
              />
            </View>
          </View>
        ) : (
          <View style={{ gap: 8 }}>
            {activeTranslation ? (
              <PrivateTranslationDisplay
                translation={activeTranslation}
                original={originalForStage}
              />
            ) : !aiEnabled ? (
              <Body tone="muted">{t('meetings.detail.translation.emptyReadOnly')}</Body>
            ) : null}

            {sharedForShownTarget ? (
              <Banner tone="info">
                <Body>
                  {t('meetings.detail.translation.sharedAvailable', {
                    language: t(translationLanguageNameKey(sharedForShownTarget.language)),
                  })}
                </Body>
              </Banner>
            ) : null}

            {statusQuery.isError ? (
              <View style={{ gap: 8 }}>
                <Banner tone="danger">
                  <Body tone="danger">
                    {formatTranslationActionError({
                      reason: statusQuery.error.reason ?? 'refused',
                      retryAfterSeconds: statusQuery.error.retryAfterSeconds,
                    })}
                  </Body>
                </Banner>
                <View style={{ alignSelf: 'flex-start' }}>
                  <SecondaryButton
                    label={t('meetings.prep.retry')}
                    busy={statusQuery.isFetching}
                    disabled={statusQuery.isFetching}
                    onPress={() => void statusQuery.refetch()}
                  />
                </View>
              </View>
            ) : translateEnabled ? (
              <View style={{ gap: 6 }}>
                {!activeTranslation ? (
                  <Body tone="muted">{t('meetings.detail.translation.desc')}</Body>
                ) : null}
                {estimateCost ? (
                  <Body tone="muted">
                    {t('meetings.detail.translation.estimateCost', { cost: estimateCost })}
                  </Body>
                ) : estimateTokens !== null && estimateTokens > 0 ? (
                  <Body tone="muted">
                    {t('meetings.detail.translation.estimateTokens', {
                      tokens: formatNumberForLocale(estimateTokens, locale),
                    })}
                  </Body>
                ) : null}
                <View style={{ alignSelf: 'flex-start' }}>
                  <SecondaryButton
                    label={
                      translatePending
                        ? t('meetings.detail.translation.running')
                        : activeTranslation
                          ? activeTranslation.stale
                            ? t('meetings.detail.translation.translateAgain')
                            : t('meetings.detail.translation.translateAgainFresh')
                          : t('meetings.detail.translation.translateButton', {
                              language: t(translationLanguageNameKey(shownTarget)),
                            })
                    }
                    busy={translatePending}
                    disabled={translatePending || isReadOnly}
                    onPress={() => void handleTranslate()}
                  />
                </View>
              </View>
            ) : (
              <Banner tone="info">
                <Body tone="muted">
                  {statusQuery.data?.reason === 'nothing'
                    ? t('meetings.detail.translation.blocked.nothing')
                    : t('meetings.detail.translation.blocked.off')}
                </Body>
              </Banner>
            )}

            {translateError ? (
              <Banner tone="danger">
                <Body tone="danger">{translateError}</Body>
              </Banner>
            ) : null}
          </View>
        )}
      </View>

      {canManageVersions ? (
        <MinutesVersionPublishModal
          visible={publishModalOpen}
          meetingId={meetingId}
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          role={role}
          isRecorder={isRecorder}
          hasPublishedMinutes={hasPublishedMinutes}
          resultsRestricted={resultsRestricted}
          isReadOnly={isReadOnly}
          accessRevoked={accessRevoked}
          targetLanguages={publishableTargets}
          initialLanguage={modalInitialLanguage}
          freshTranslations={freshPublishedTranslations}
          publishedVersions={publishedVersions}
          runIdsByLanguage={runIdsByLanguage}
          onPublished={(lang) => {
            if (!mountedRef.current || scopeRef.current !== currentScope) return;
            setVersionNotice({
              tone: 'info',
              text: t('meetings.detail.minutesVersion.publishedSuccess', {
                language: t(translationLanguageNameKey(lang)),
              }),
            });
            setActiveVersionLang(lang);
            void Promise.all([
              qc.invalidateQueries({ queryKey: versionsQueryKey, exact: true }),
              qc.invalidateQueries({
                queryKey: [
                  'meetings',
                  'followup-draft',
                  serverUrl,
                  orgSlug,
                  userId ?? '',
                  meetingId,
                ],
              }),
            ]);
          }}
          onClose={() => {
            if (mountedRef.current) {
              setPublishModalOpen(false);
            }
          }}
          onScopeRevoked={onScopeRevoked}
          onMeetingNotFound={onMeetingNotFound}
        />
      ) : null}
    </View>
  );
}
