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
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import { MinutesVersionPublishModal } from './MinutesVersionPublishModal.tsx';
import {
  canManageMinutesVersions,
  canTranslateStage,
  canViewMinutesVersions,
  defaultTranslationTargetFor,
  formatAskEstimateCost,
  formatPublishedMinutesVersionForShare,
  ITEMS_PER_MEETING_MAX,
  RESULT_DECISIONS_MAX,
  safeMeetingErrorKey,
  TRANSLATION_SEGMENT_TEXT_MAX,
  TRANSLATION_SEGMENTS_MAX,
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
  scope?: string;
  epoch?: number;
};

const EMPTY_VERSIONS: readonly MinutesVersion[] = [];
const EMPTY_TRANSLATIONS: readonly TranslationView[] = [];
export const MAX_MINUTES_TRANSLATION_DECISIONS = RESULT_DECISIONS_MAX;
export const MAX_MINUTES_TRANSLATION_ITEMS = ITEMS_PER_MEETING_MAX;
export const MAX_MINUTES_TRANSLATION_SEGMENTS = TRANSLATION_SEGMENTS_MAX;
export const MAX_MINUTES_TRANSLATION_SHARE_TITLE_CODE_POINTS = 200;
const MAX_TRANSLATION_SEGMENT_CODES = 12;

/**
 * Fail-closed user binding check: requires a non-empty userId and an exact
 * match against session.boundUserId() (#11240).
 */
export function isStrictlyBoundTranslationUser(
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

function safeRetryAfterSeconds(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return Math.max(1, Math.ceil(value));
}

function sanitizeBoundedDisplayLine(
  raw: unknown,
  maxCodePoints = TRANSLATION_SEGMENT_TEXT_MAX,
): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const preBounded = raw.length > maxCodePoints * 2 ? raw.slice(0, maxCodePoints * 2) : raw;
  const cleaned = sanitizeHermesDisplayLine(preBounded);
  if (cleaned.length <= maxCodePoints) return cleaned;
  return Array.from(cleaned).slice(0, maxCodePoints).join('').trim();
}

function splitHermesDisplayLines(raw: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x0d) {
      lines.push(raw.slice(start, i));
      if (i + 1 < raw.length && raw.charCodeAt(i + 1) === 0x0a) {
        i += 1;
      }
      start = i + 1;
    } else if (code === 0x0a || code === 0x85 || code === 0x2028 || code === 0x2029) {
      lines.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  lines.push(raw.slice(start));
  return lines;
}

function sanitizeBoundedDisplayBlock(
  raw: unknown,
  maxCodePoints = TRANSLATION_SEGMENT_TEXT_MAX,
): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const preBounded = raw.length > maxCodePoints * 2 ? raw.slice(0, maxCodePoints * 2) : raw;
  const lines = splitHermesDisplayLines(preBounded);
  const cleanedLines: string[] = [];
  let consecutiveEmpty = 0;
  for (const line of lines) {
    const cleaned = sanitizeHermesDisplayLine(line);
    if (cleaned === '') {
      if (cleanedLines.length > 0 && consecutiveEmpty === 0) {
        cleanedLines.push('');
        consecutiveEmpty = 1;
      }
      continue;
    }
    consecutiveEmpty = 0;
    cleanedLines.push(cleaned);
  }
  while (cleanedLines.length > 0 && cleanedLines[cleanedLines.length - 1] === '') {
    cleanedLines.pop();
  }
  const joined = cleanedLines.join('\n');
  if (joined.length <= maxCodePoints) return joined;
  return Array.from(joined).slice(0, maxCodePoints).join('').trim();
}

function buildBoundedSanitizedPublishedVersion(version: MinutesVersion): MinutesVersion {
  const rawSegments = Array.isArray(version.segments)
    ? version.segments.slice(0, MAX_MINUTES_TRANSLATION_SEGMENTS)
    : [];
  const segments: MinutesVersion['segments'] = [];
  let hasSummary = false;
  let decisionCount = 0;
  let itemCount = 0;
  const seenItemKeys = new Set<string>();
  for (const seg of rawSegments) {
    if (seg.key === 'summary') {
      if (hasSummary) continue;
      const cleaned = sanitizeBoundedDisplayBlock(seg.text);
      if (cleaned !== '') {
        hasSummary = true;
        segments.push({ key: seg.key, text: cleaned });
      }
      continue;
    }
    if (seg.key.startsWith('decision:')) {
      if (decisionCount >= MAX_MINUTES_TRANSLATION_DECISIONS) continue;
      const cleaned = sanitizeBoundedDisplayBlock(seg.text);
      if (cleaned !== '') {
        decisionCount += 1;
        segments.push({ key: seg.key, text: cleaned });
      }
      continue;
    }
    if (seg.key.startsWith('item:')) {
      if (itemCount >= MAX_MINUTES_TRANSLATION_ITEMS || seenItemKeys.has(seg.key)) continue;
      const cleaned = sanitizeBoundedDisplayBlock(seg.text);
      if (cleaned !== '') {
        seenItemKeys.add(seg.key);
        itemCount += 1;
        segments.push({ key: seg.key, text: cleaned });
      }
    }
  }
  return {
    ...version,
    segments,
  };
}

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
  const waitSeconds = safeRetryAfterSeconds(outcome.retryAfterSeconds);
  if (
    (outcome.reason === 'rate-limited' || outcome.reason === 'summary-busy') &&
    waitSeconds !== null
  ) {
    return t('meetings.detail.error.rateLimitedWait', {
      seconds: String(waitSeconds),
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
  const items: Array<{ id: string; title: string }> = [];
  for (const item of results?.items ?? []) {
    if (items.length >= MAX_MINUTES_TRANSLATION_ITEMS) break;
    if (item.stage === stage && item.title.trim() !== '') {
      items.push({ id: item.id, title: item.title });
    }
  }
  return {
    summary: view?.summary ?? '',
    decisions: (view?.decisions ?? []).slice(0, MAX_MINUTES_TRANSLATION_DECISIONS),
    items,
  };
}

export function PublishedVersionDisplay(props: { version: MinutesVersion }) {
  const palette = usePalette();
  const boundedSegments = useMemo(
    () =>
      Array.isArray(props.version.segments)
        ? props.version.segments.slice(0, MAX_MINUTES_TRANSLATION_SEGMENTS)
        : [],
    [props.version.segments],
  );

  const summary = useMemo(() => {
    for (const seg of boundedSegments) {
      if (seg.key === 'summary') {
        return sanitizeBoundedDisplayBlock(seg.text);
      }
    }
    return '';
  }, [boundedSegments]);

  const decisions = useMemo(() => {
    const out: string[] = [];
    for (const seg of boundedSegments) {
      if (out.length >= MAX_MINUTES_TRANSLATION_DECISIONS) break;
      if (!seg.key.startsWith('decision:')) continue;
      const cleaned = sanitizeBoundedDisplayBlock(seg.text);
      if (cleaned !== '') {
        out.push(cleaned);
      }
    }
    return out;
  }, [boundedSegments]);

  const items = useMemo(() => {
    const out: Array<{ key: string; text: string }> = [];
    const seenKeys = new Set<string>();
    for (const seg of boundedSegments) {
      if (out.length >= MAX_MINUTES_TRANSLATION_ITEMS) break;
      if (!seg.key.startsWith('item:') || seenKeys.has(seg.key)) continue;
      const cleaned = sanitizeBoundedDisplayBlock(seg.text);
      if (cleaned !== '') {
        seenKeys.add(seg.key);
        out.push({ key: seg.key, text: cleaned });
      }
    }
    return out;
  }, [boundedSegments]);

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

export function PrivateTranslationDisplay(props: {
  translation: TranslationView;
  original: { summary: string; decisions: string[]; items: Array<{ id: string; title: string }> };
}) {
  const palette = usePalette();
  const byKey = useMemo(() => {
    const map = new Map<string, TranslationSegment>();
    const boundedSegments = Array.isArray(props.translation.segments)
      ? props.translation.segments.slice(0, MAX_MINUTES_TRANSLATION_SEGMENTS)
      : [];
    for (const seg of boundedSegments) {
      if (typeof seg.key === 'string' && !map.has(seg.key)) {
        map.set(seg.key, seg);
      }
    }
    return map;
  }, [props.translation.segments]);

  function renderSegmentLine(segKey: string, originalText: string, prefix = '') {
    const seg = byKey.get(segKey);
    if (!seg) return null;
    const uniqueCodes = Array.from(new Set(Array.isArray(seg.codes) ? seg.codes : [])).slice(
      0,
      MAX_TRANSLATION_SEGMENT_CODES,
    );
    if (seg.state === 'refused') {
      const safeOriginal = sanitizeBoundedDisplayBlock(originalText);
      if (safeOriginal === '') return null;
      return (
        <View key={segKey} style={{ gap: 4 }}>
          <Body>{`${prefix}${safeOriginal}`}</Body>
          <View style={styles.actionsRow}>
            <Badge label={t('meetings.detail.translation.refusedOriginal')} tone="warn" />
            {uniqueCodes.map((code) => (
              <Badge key={code} label={t(translationCodeLabelKey(code))} tone="warn" />
            ))}
          </View>
        </View>
      );
    }
    const safeTranslated = sanitizeBoundedDisplayBlock(seg.text);
    if (safeTranslated === '') return null;
    return (
      <View key={segKey} style={{ gap: 4 }}>
        <Body>{`${prefix}${safeTranslated}`}</Body>
        {seg.state === 'warn' || uniqueCodes.length > 0 ? (
          <View style={styles.actionsRow}>
            {uniqueCodes.map((code) => (
              <Badge key={code} label={t(translationCodeLabelKey(code))} tone="warn" />
            ))}
          </View>
        ) : null}
      </View>
    );
  }

  const safeSummaryOriginal = sanitizeBoundedDisplayBlock(props.original.summary);
  const summaryNode = safeSummaryOriginal
    ? renderSegmentLine('summary', safeSummaryOriginal)
    : null;
  const boundedDecisions = props.original.decisions.slice(0, MAX_MINUTES_TRANSLATION_DECISIONS);
  const decisionNodes = boundedDecisions
    .map((d, i) => renderSegmentLine(`decision:${i}`, d, '- '))
    .filter((n): n is NonNullable<typeof n> => n !== null);
  const boundedItems = props.original.items.slice(0, MAX_MINUTES_TRANSLATION_ITEMS);
  const itemNodes = boundedItems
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
        <View accessibilityRole="alert" accessibilityLiveRegion="polite">
          <Banner tone="warn">
            <Body tone="warning">{t('meetings.detail.translation.staleNotice')}</Body>
          </Banner>
        </View>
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
  const currentScope = `${serverUrl}\0${orgSlug}\0${userId ?? ''}\0${meetingId}`;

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
  const [versionsRetrying, setVersionsRetrying] = useState(false);
  const [translationsRetrying, setTranslationsRetrying] = useState(false);
  const [statusRetrying, setStatusRetrying] = useState(false);
  const [, setSessionBindRevision] = useState(0);

  const mountedRef = useRef(true);
  const translateActingRef = useRef(false);
  const translateSeqRef = useRef(0);
  const unpublishActingRef = useRef(false);
  const unpublishSeqRef = useRef(0);
  const unpublishAlertOpenRef = useRef(false);
  const unpublishAlertSeqRef = useRef(0);
  const shareActingRef = useRef(false);
  const shareSeqRef = useRef(0);
  const versionsRefetchingRef = useRef(false);
  const versionsRetrySeqRef = useRef(0);
  const translationsRefetchingRef = useRef(false);
  const translationsRetrySeqRef = useRef(0);
  const statusRefetchingRef = useRef(false);
  const statusRetrySeqRef = useRef(0);
  const scopeRef = useRef(currentScope);
  const hasPublishedMinutesRef = useRef(hasPublishedMinutes);
  const accessFenceRef = useRef({ accessRevoked, resultsRestricted });
  accessFenceRef.current = { accessRevoked, resultsRestricted };
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);

  const effectiveStage: TranslationStage =
    isRecorder && hasDraftMinutes && selectedStage === 'draft'
      ? 'draft'
      : hasPublishedMinutes
        ? 'published'
        : 'draft';

  const versionsQueryKey = useMemo(
    () => ['meetings', 'minutes-versions', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );
  const translationsQueryKey = useMemo(
    () => ['meetings', 'translations', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );
  const statusScopeQueryKey = useMemo(
    () => ['meetings', 'translation-status', serverUrl, orgSlug, userId ?? '', meetingId] as const,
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

  function purgeCardQueries(
    versionsKey: readonly unknown[],
    translationsKey: readonly unknown[],
    statusPrefixKey: readonly unknown[],
  ) {
    for (const target of [
      { queryKey: versionsKey, exact: true },
      { queryKey: translationsKey, exact: true },
      { queryKey: statusPrefixKey, exact: false },
    ]) {
      try {
        void Promise.resolve(qc.cancelQueries(target)).catch(() => undefined);
      } catch {
        // Never block scope teardown or revocation on synchronous cancel failures.
      }
      try {
        qc.removeQueries(target);
      } catch {
        // Never block scope teardown or revocation on synchronous cache purge failures.
      }
    }
  }

  function resetTransientState() {
    translateActingRef.current = false;
    translateSeqRef.current += 1;
    unpublishActingRef.current = false;
    unpublishSeqRef.current += 1;
    unpublishAlertOpenRef.current = false;
    unpublishAlertSeqRef.current += 1;
    shareActingRef.current = false;
    shareSeqRef.current += 1;
    versionsRefetchingRef.current = false;
    versionsRetrySeqRef.current += 1;
    translationsRefetchingRef.current = false;
    translationsRetrySeqRef.current += 1;
    statusRefetchingRef.current = false;
    statusRetrySeqRef.current += 1;
    if (!mountedRef.current) return;
    setPublishModalOpen(false);
    setTranslatePending(false);
    setTranslateError(null);
    setUnpublishPendingLang(null);
    setVersionNotice(null);
    setShareBusyMode(null);
    setShareFeedback(null);
    setVersionsRetrying(false);
    setTranslationsRetrying(false);
    setStatusRetrying(false);
  }

  function handleScopeRevokedTeardown() {
    purgeCardQueries(versionsQueryKey, translationsQueryKey, statusScopeQueryKey);
    resetTransientState();
    onScopeRevokedRef.current();
  }

  function handleMeetingNotFoundTeardown() {
    purgeCardQueries(versionsQueryKey, translationsQueryKey, statusScopeQueryKey);
    resetTransientState();
    onMeetingNotFoundRef.current();
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      resetTransientState();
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
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    resetTransientState();
    setSelectedStage(hasPublishedMinutesRef.current ? 'published' : 'draft');
    setPickedTarget(undefined);
    setActiveVersionLang(null);
    setRunIdsByLanguage({});
    return () => {
      purgeCardQueries(versionsQueryKey, translationsQueryKey, statusScopeQueryKey);
    };
  }, [currentScope, versionsQueryKey, translationsQueryKey, statusScopeQueryKey, qc]);

  useEffect(() => {
    if (!hasPublishedMinutes) {
      setPublishModalOpen(false);
    } else {
      setSelectedStage('published');
    }
  }, [hasPublishedMinutes]);

  useEffect(() => {
    if (!aiEnabled) {
      translateActingRef.current = false;
      translateSeqRef.current += 1;
      setTranslatePending(false);
      setTranslateError(null);
    }
  }, [aiEnabled]);

  useEffect(() => {
    if (isReadOnly || accessRevoked || resultsRestricted) {
      resetTransientState();
      purgeCardQueries(versionsQueryKey, translationsQueryKey, statusScopeQueryKey);
    }
  }, [
    isReadOnly,
    accessRevoked,
    resultsRestricted,
    versionsQueryKey,
    translationsQueryKey,
    statusScopeQueryKey,
    qc,
  ]);

  const hasStrictUserBinding = isStrictlyBoundTranslationUser(session.boundUserId(), userId);

  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    const initialState = session.state();
    let wasOnlineTenant =
      initialState.status === 'active' &&
      !initialState.readOnly &&
      serverUrl.trim().length > 0 &&
      orgSlug.trim().length > 0 &&
      initialState.serverUrl === serverUrl &&
      initialState.orgSlug === orgSlug &&
      isStrictlyBoundTranslationUser(session.boundUserId(), userId);
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      const sameOnlineTenant =
        !epochChanged &&
        cur.status === 'active' &&
        !cur.readOnly &&
        serverUrl.trim().length > 0 &&
        orgSlug.trim().length > 0 &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        isStrictlyBoundTranslationUser(bound, userId);
      if (!sameOnlineTenant) {
        const hadOnlineTenant = wasOnlineTenant;
        wasOnlineTenant = false;
        resetTransientState();
        purgeCardQueries(versionsQueryKey, translationsQueryKey, statusScopeQueryKey);
        if (hadOnlineTenant && mountedRef.current) {
          setSessionBindRevision((n) => n + 1);
        }
      } else if (!wasOnlineTenant) {
        wasOnlineTenant = true;
        if (mountedRef.current) {
          setSessionBindRevision((n) => n + 1);
        }
      }
    });
  }, [
    serverUrl,
    orgSlug,
    userId,
    meetingId,
    versionsQueryKey,
    translationsQueryKey,
    statusScopeQueryKey,
    qc,
  ]);

  function isSameTenantEpoch(startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      serverUrl.trim().length > 0 &&
      orgSlug.trim().length > 0 &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isStrictlyBoundTranslationUser(bound, userId)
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
  const canTranslateCurrentStage =
    canTranslateStage({
      stage: effectiveStage,
      isRecorder,
      role,
      accessRevoked,
    }) && (effectiveStage === 'published' ? hasPublishedMinutes : hasDraftMinutes);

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
        err.retryAfterSeconds = safeRetryAfterSeconds(outcome.retryAfterSeconds);
        err.scope = activeScope;
        err.epoch = startEpoch;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          revokedErrRef.current = err;
          handleScopeRevokedTeardown();
        } else if (outcome.reason === 'not-found') {
          notFoundErrRef.current = err;
          handleMeetingNotFoundTeardown();
        }
        throw err;
      }
      return outcome.value;
    },
    enabled: canViewVersions && hasLiveDetail && !isReadOnly && hasStrictUserBinding,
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
        err.retryAfterSeconds = safeRetryAfterSeconds(outcome.retryAfterSeconds);
        err.scope = activeScope;
        err.epoch = startEpoch;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          revokedErrRef.current = err;
          handleScopeRevokedTeardown();
        } else if (outcome.reason === 'not-found') {
          notFoundErrRef.current = err;
          handleMeetingNotFoundTeardown();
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
      !isReadOnly &&
      hasStrictUserBinding,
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
        err.retryAfterSeconds = safeRetryAfterSeconds(outcome.retryAfterSeconds);
        err.scope = activeScope;
        err.epoch = startEpoch;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          revokedErrRef.current = err;
          handleScopeRevokedTeardown();
        } else if (outcome.reason === 'not-found') {
          notFoundErrRef.current = err;
          handleMeetingNotFoundTeardown();
        }
        throw err;
      }
      return outcome.value;
    },
    enabled:
      canTranslateCurrentStage &&
      !resultsRestricted &&
      hasLiveDetail &&
      !isReadOnly &&
      hasStrictUserBinding,
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    if (!mountedRef.current || scopeRef.current !== currentScope) return;
    for (const err of [versionsQuery.error, translationsQuery.error, statusQuery.error]) {
      if (!err) continue;
      if (err.scope !== undefined && err.scope !== currentScope) continue;
      if (err.epoch !== undefined && !isSameTenantEpoch(err.epoch)) continue;
      if (err.reason === 'module-disabled' || err.reason === 'auth') {
        if (revokedErrRef.current !== err) {
          revokedErrRef.current = err;
          handleScopeRevokedTeardown();
        }
      } else if (err.reason === 'not-found') {
        if (notFoundErrRef.current !== err) {
          notFoundErrRef.current = err;
          handleMeetingNotFoundTeardown();
        }
      }
    }
  }, [versionsQuery.error, translationsQuery.error, statusQuery.error, currentScope]);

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

  async function handleRetryVersions() {
    if (
      !mountedRef.current ||
      isReadOnly ||
      accessRevoked ||
      resultsRestricted ||
      versionsQuery.isFetching ||
      versionsRefetchingRef.current
    ) {
      return;
    }
    const activeScope = currentScope;
    const startEpoch = meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(startEpoch)) return;
    const seq = ++versionsRetrySeqRef.current;
    versionsRefetchingRef.current = true;
    setVersionsRetrying(true);
    try {
      await versionsQuery.refetch();
    } catch {
      // Query error state renders inline; never surface an unhandled rejection from Retry.
    } finally {
      if (scopeRef.current === activeScope && versionsRetrySeqRef.current === seq) {
        versionsRefetchingRef.current = false;
        if (mountedRef.current) {
          setVersionsRetrying(false);
        }
      }
    }
  }

  async function handleRetryTranslations() {
    if (
      !mountedRef.current ||
      isReadOnly ||
      accessRevoked ||
      resultsRestricted ||
      translationsQuery.isFetching ||
      translationsRefetchingRef.current
    ) {
      return;
    }
    const activeScope = currentScope;
    const startEpoch = meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(startEpoch)) return;
    const seq = ++translationsRetrySeqRef.current;
    translationsRefetchingRef.current = true;
    setTranslationsRetrying(true);
    try {
      await translationsQuery.refetch();
    } catch {
      // Query error state renders inline; never surface an unhandled rejection from Retry.
    } finally {
      if (scopeRef.current === activeScope && translationsRetrySeqRef.current === seq) {
        translationsRefetchingRef.current = false;
        if (mountedRef.current) {
          setTranslationsRetrying(false);
        }
      }
    }
  }

  async function handleRetryStatus() {
    if (
      !mountedRef.current ||
      isReadOnly ||
      accessRevoked ||
      resultsRestricted ||
      statusQuery.isFetching ||
      statusRefetchingRef.current
    ) {
      return;
    }
    const activeScope = currentScope;
    const startEpoch = meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(startEpoch)) return;
    const seq = ++statusRetrySeqRef.current;
    statusRefetchingRef.current = true;
    setStatusRetrying(true);
    try {
      await statusQuery.refetch();
    } catch {
      // Query error state renders inline; never surface an unhandled rejection from Retry.
    } finally {
      if (scopeRef.current === activeScope && statusRetrySeqRef.current === seq) {
        statusRefetchingRef.current = false;
        if (mountedRef.current) {
          setStatusRetrying(false);
        }
      }
    }
  }

  async function handleTranslate() {
    if (
      !mountedRef.current ||
      !canTranslateCurrentStage ||
      !aiEnabled ||
      isReadOnly ||
      translatePending ||
      translateActingRef.current
    ) {
      return;
    }

    const startEpoch = meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(startEpoch)) return;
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
          handleScopeRevokedTeardown();
          return;
        }
        if (outcome.reason === 'not-found') {
          handleMeetingNotFoundTeardown();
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
        Promise.resolve(qc.invalidateQueries({ queryKey: translationsQueryKey, exact: true })).catch(
          () => undefined,
        ),
        Promise.resolve(qc.invalidateQueries({ queryKey: statusQueryKey, exact: true })).catch(
          () => undefined,
        ),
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
    if (
      !mountedRef.current ||
      !canManageVersions ||
      isReadOnly ||
      unpublishPendingLang !== null ||
      unpublishActingRef.current ||
      unpublishAlertOpenRef.current
    ) {
      return;
    }
    const activeScope = currentScope;
    const startEpoch = meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(startEpoch)) return;
    const confirmSeq = unpublishSeqRef.current;
    const alertSeq = ++unpublishAlertSeqRef.current;
    unpublishAlertOpenRef.current = true;
    let handled = false;
    const releaseAlertGuard = () => {
      if (unpublishAlertSeqRef.current === alertSeq) {
        unpublishAlertOpenRef.current = false;
      }
    };
    const langName = t(translationLanguageNameKey(language));
    try {
      Alert.alert(
        t('meetings.detail.minutesVersion.unpublishConfirmTitle', { language: langName }),
        t('meetings.detail.minutesVersion.unpublishConfirmBody', { language: langName }),
        [
          {
            text: t('meetings.detail.minutesVersion.unpublishCancel'),
            style: 'cancel',
            onPress: () => {
              handled = true;
              releaseAlertGuard();
            },
          },
          {
            text: t('meetings.detail.minutesVersion.unpublishConfirmAction'),
            style: 'destructive',
            onPress: () => {
              if (handled) return;
              handled = true;
              const stillCurrentAlert = unpublishAlertSeqRef.current === alertSeq;
              releaseAlertGuard();
              if (
                !stillCurrentAlert ||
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
          handleScopeRevokedTeardown();
          return;
        }
        if (outcome.reason === 'not-found') {
          handleMeetingNotFoundTeardown();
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
        Promise.resolve(qc.invalidateQueries({ queryKey: versionsQueryKey, exact: true })).catch(
          () => undefined,
        ),
        Promise.resolve(
          qc.invalidateQueries({
            queryKey: ['meetings', 'followup-draft', serverUrl, orgSlug, userId ?? '', meetingId],
          }),
        ).catch(() => undefined),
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
    if (
      !mountedRef.current ||
      !activePublishedVersion ||
      shareActingRef.current ||
      accessRevoked ||
      resultsRestricted ||
      accessFenceRef.current.accessRevoked ||
      accessFenceRef.current.resultsRestricted
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    if (!isSameTenantEpoch(startEpoch)) return;

    const safeShareTitle = sanitizeBoundedDisplayLine(
      meetingTitle,
      MAX_MINUTES_TRANSLATION_SHARE_TITLE_CODE_POINTS,
    );
    const safeVersion = buildBoundedSanitizedPublishedVersion(activePublishedVersion);
    const publishedItems = (results?.items ?? [])
      .filter((item) => item.stage === 'published')
      .slice(0, MAX_MINUTES_TRANSLATION_ITEMS);
    const text = formatPublishedMinutesVersionForShare({
      title: safeShareTitle,
      heldAtLabel,
      place: meetingPlace,
      version: safeVersion,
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
          shareSeqRef.current !== seq ||
          accessFenceRef.current.accessRevoked ||
          accessFenceRef.current.resultsRestricted ||
          !isSameTenantEpoch(startEpoch)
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
        ...(safeShareTitle ? { title: safeShareTitle } : {}),
        message: text,
      });
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        shareSeqRef.current !== seq ||
        accessFenceRef.current.accessRevoked ||
        accessFenceRef.current.resultsRestricted ||
        !isSameTenantEpoch(startEpoch)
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
        shareSeqRef.current !== seq ||
        accessFenceRef.current.accessRevoked ||
        accessFenceRef.current.resultsRestricted ||
        !isSameTenantEpoch(startEpoch)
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

  const renderEpoch = meetingsCache.epoch();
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
              <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
                <Banner tone="danger">
                  <Body tone="danger">
                    {formatTranslationActionError({
                      reason: versionsQuery.error.reason ?? 'refused',
                      retryAfterSeconds: versionsQuery.error.retryAfterSeconds,
                    })}
                  </Body>
                </Banner>
              </View>
              <View style={{ alignSelf: 'flex-start' }}>
                <SecondaryButton
                  label={t('meetings.prep.retry')}
                  busy={versionsQuery.isFetching || versionsRetrying}
                  disabled={versionsQuery.isFetching || versionsRetrying || isReadOnly}
                  onPress={() => void handleRetryVersions()}
                />
              </View>
            </View>
          ) : null}

          {publishedVersions.length > 0 ? (
            <View style={{ gap: 8 }}>
              <View
                accessibilityRole="radiogroup"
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
                    <View
                      accessibilityRole={shareFeedback.tone === 'danger' ? 'alert' : undefined}
                      accessibilityLiveRegion={
                        shareFeedback.tone === 'danger' ? 'assertive' : 'polite'
                      }
                    >
                      <Banner tone={shareFeedback.tone === 'danger' ? 'danger' : 'info'}>
                        <Body tone={shareFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                          {shareFeedback.text}
                        </Body>
                      </Banner>
                    </View>
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : null}

          {versionNotice ? (
            <View
              accessibilityRole={versionNotice.tone === 'danger' ? 'alert' : undefined}
              accessibilityLiveRegion={versionNotice.tone === 'danger' ? 'assertive' : 'polite'}
            >
              <Banner tone={versionNotice.tone === 'danger' ? 'danger' : 'info'}>
                <Body tone={versionNotice.tone === 'danger' ? 'danger' : 'normal'}>
                  {versionNotice.text}
                </Body>
              </Banner>
            </View>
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
            <View
              accessibilityRole="radiogroup"
              accessibilityLabel={t('meetings.detail.translation.stageLabel')}
              style={styles.actionsRow}
            >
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
            <View
              accessibilityRole="radiogroup"
              accessibilityLabel={t('meetings.detail.translation.targetLabel')}
              style={styles.actionsRow}
            >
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
          <View accessibilityLiveRegion="polite">
            <Banner tone="info">
              <Body tone="muted">{t('meetings.detail.translation.blocked.offline')}</Body>
            </Banner>
          </View>
        ) : translationsQuery.isPending ? (
          <View
            accessibilityLiveRegion="polite"
            style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}
          >
            <ActivityIndicator accessibilityLabel={t('meetings.detail.translation.loading')} />
            <Body tone="muted">{t('meetings.detail.translation.loading')}</Body>
          </View>
        ) : translationsQuery.isError ? (
          <View style={{ gap: 8 }}>
            <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
              <Banner tone="danger">
                <Body tone="danger">
                  {formatTranslationActionError({
                    reason: translationsQuery.error.reason ?? 'refused',
                    retryAfterSeconds: translationsQuery.error.retryAfterSeconds,
                  })}
                </Body>
              </Banner>
            </View>
            <View style={{ alignSelf: 'flex-start' }}>
              <SecondaryButton
                label={t('meetings.prep.retry')}
                busy={translationsQuery.isFetching || translationsRetrying}
                disabled={translationsQuery.isFetching || translationsRetrying || isReadOnly}
                onPress={() => void handleRetryTranslations()}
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
              <View accessibilityLiveRegion="polite">
                <Banner tone="info">
                  <Body>
                    {t('meetings.detail.translation.sharedAvailable', {
                      language: t(translationLanguageNameKey(sharedForShownTarget.language)),
                    })}
                  </Body>
                </Banner>
              </View>
            ) : null}

            {statusQuery.isError ? (
              <View style={{ gap: 8 }}>
                <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
                  <Banner tone="danger">
                    <Body tone="danger">
                      {formatTranslationActionError({
                        reason: statusQuery.error.reason ?? 'refused',
                        retryAfterSeconds: statusQuery.error.retryAfterSeconds,
                      })}
                    </Body>
                  </Banner>
                </View>
                <View style={{ alignSelf: 'flex-start' }}>
                  <SecondaryButton
                    label={t('meetings.prep.retry')}
                    busy={statusQuery.isFetching || statusRetrying}
                    disabled={statusQuery.isFetching || statusRetrying || isReadOnly}
                    onPress={() => void handleRetryStatus()}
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
              <View accessibilityLiveRegion="polite">
                <Banner tone="info">
                  <Body tone="muted">
                    {statusQuery.data?.reason === 'nothing'
                      ? t('meetings.detail.translation.blocked.nothing')
                      : t('meetings.detail.translation.blocked.off')}
                  </Body>
                </Banner>
              </View>
            )}

            {translateError ? (
              <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
                <Banner tone="danger">
                  <Body tone="danger">{translateError}</Body>
                </Banner>
              </View>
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
            if (
              !mountedRef.current ||
              scopeRef.current !== currentScope ||
              !canManageVersionsRef.current ||
              accessFenceRef.current.accessRevoked ||
              accessFenceRef.current.resultsRestricted ||
              !isSameOnlineTenantEpoch(renderEpoch)
            ) {
              return;
            }
            setVersionNotice({
              tone: 'info',
              text: t('meetings.detail.minutesVersion.publishedSuccess', {
                language: t(translationLanguageNameKey(lang)),
              }),
            });
            setActiveVersionLang(lang);
            void Promise.all([
              Promise.resolve(
                qc.invalidateQueries({ queryKey: versionsQueryKey, exact: true }),
              ).catch(() => undefined),
              Promise.resolve(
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
              ).catch(() => undefined),
            ]);
          }}
          onClose={() => {
            if (mountedRef.current) {
              setPublishModalOpen(false);
            }
          }}
          onScopeRevoked={handleScopeRevokedTeardown}
          onMeetingNotFound={handleMeetingNotFoundTeardown}
        />
      ) : null}
    </View>
  );
}
