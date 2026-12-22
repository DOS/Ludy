// SPDX-License-Identifier: AGPL-3.0-only
// 1-Tap Zalo / Group Chat Recap modal (issue #9718, Refs #4889, Slice 3s):
// Deterministic AI-off plain-text recap prefilled immediately from published minutes (works 100%
// with AI off and offline, zero raw UUID leaks, excludes unreviewed AI-tainted drafts and redacted
// minutes), with optional lazy Vy rewrite (`meetings.chatRecap.status` + `meetings.chatRecap.write`)
// clearly marked as a Vy suggestion for human review and editing before manual Copy or Share.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import type { SharePort } from '../../platform/share.ts';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  LinkButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  loadMeetingChatRecapStatus,
  writeMeetingChatRecap,
  type MeetingActionFailureReason,
} from './actions.ts';
import { isUnicodeControlOrFormat } from './hermes-unicode.ts';
import {
  buildDeterministicChatRecap,
  canRequestVyChatRecap,
  chatRecapBlockedReasonKey,
  chatRecapRunErrorCodeKey,
  formatAskEstimateCost,
  safeMeetingErrorKey,
  type MeetingChatRecapAnswer,
  type MeetingChatRecapStatus,
  type MeetingResults,
  type OrgMemberSummary,
} from './model.ts';

interface ChatRecapModalProps {
  visible: boolean;
  meetingId: string;
  meetingTitle: string;
  heldAtLabel: string | null;
  results: MeetingResults | null | undefined;
  orgMembers: readonly OrgMemberSummary[];
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  aiEnabled: boolean;
  isReadOnly: boolean;
  accessRevoked: boolean;
  resultsRestricted: boolean;
  sharePort: SharePort;
  onClose: () => void;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  epoch?: number;
  scope?: string;
};

type RecapSource = 'deterministic' | 'vy';

function safeNormalizeNfc(raw: string): string {
  if (typeof raw.normalize !== 'function') return raw;
  try {
    return raw.normalize('NFC');
  } catch {
    return raw;
  }
}

function isLineBreakCode(code: number): boolean {
  return code === 0x0a || code === 0x0d || code === 0x85 || code === 0x2028 || code === 0x2029;
}

function isHorizontalWhitespaceControl(code: number): boolean {
  return code === 0x09 || code === 0x0b || code === 0x0c;
}

function isEmojiOrSymbolCodePoint(cp: number): boolean {
  if (isUnicodeControlOrFormat(cp)) return false;
  return (
    cp === 0x00a9 ||
    cp === 0x00ae ||
    cp === 0x203c ||
    cp === 0x2049 ||
    cp === 0x2122 ||
    cp === 0x2139 ||
    (cp >= 0x2194 && cp <= 0x2bff) ||
    cp === 0x3030 ||
    cp === 0x303d ||
    cp === 0x3297 ||
    cp === 0x3299 ||
    cp >= 0x1f000
  );
}

function isKeycapBase(cp: number): boolean {
  return (cp >= 0x30 && cp <= 0x39) || cp === 0x23 || cp === 0x2a;
}

function peekCodePoint(raw: string, index: number): number | null {
  if (index >= raw.length) return null;
  const code = raw.charCodeAt(index);
  if (code >= 0xd800 && code <= 0xdbff) {
    if (index + 1 < raw.length) {
      const next = raw.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        return 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
      }
    }
    return null;
  }
  if (code >= 0xdc00 && code <= 0xdfff) return null;
  return code;
}

function scrubHermesText(
  raw: string,
  preserveNewlines: boolean,
  preserveEmojiSequences = false,
): string {
  let out = '';
  let chunkStart = 0;
  let prevIsEmojiBase = false;
  let prevCanJoinZwj = false;
  let prevIsKeycapBase = false;

  const resetEmojiContext = () => {
    prevIsEmojiBase = false;
    prevCanJoinZwj = false;
    prevIsKeycapBase = false;
  };

  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          if (isUnicodeControlOrFormat(cp)) {
            if (i > chunkStart) out += raw.slice(chunkStart, i);
            chunkStart = i + 2;
            resetEmojiContext();
          } else {
            const emoji = isEmojiOrSymbolCodePoint(cp);
            prevIsEmojiBase = emoji;
            prevCanJoinZwj = emoji;
            prevIsKeycapBase = false;
          }
          i += 1;
          continue;
        }
      }
      if (i > chunkStart) out += raw.slice(chunkStart, i);
      chunkStart = i + 1;
      resetEmojiContext();
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      if (i > chunkStart) out += raw.slice(chunkStart, i);
      chunkStart = i + 1;
      resetEmojiContext();
      continue;
    }
    if (preserveEmojiSequences) {
      if (
        code === 0xfe0f &&
        (prevIsEmojiBase || (prevIsKeycapBase && peekCodePoint(raw, i + 1) === 0x20e3))
      ) {
        prevCanJoinZwj = prevIsEmojiBase;
        prevIsEmojiBase = false;
        prevIsKeycapBase = false;
        continue;
      }
      if (code === 0x200d && prevCanJoinZwj) {
        const nextCp = peekCodePoint(raw, i + 1);
        if (nextCp !== null && isEmojiOrSymbolCodePoint(nextCp)) {
          resetEmojiContext();
          continue;
        }
      }
    }
    if (isLineBreakCode(code)) {
      resetEmojiContext();
      if (preserveNewlines) {
        if (code === 0x0a) {
          continue;
        }
        if (i > chunkStart) out += raw.slice(chunkStart, i);
        out += '\n';
        if (code === 0x0d && i + 1 < raw.length && raw.charCodeAt(i + 1) === 0x0a) {
          i += 1;
        }
        chunkStart = i + 1;
        continue;
      }
      if (i > chunkStart) out += raw.slice(chunkStart, i);
      out += ' ';
      chunkStart = i + 1;
      continue;
    }
    if (isHorizontalWhitespaceControl(code)) {
      resetEmojiContext();
      if (i > chunkStart) out += raw.slice(chunkStart, i);
      out += ' ';
      chunkStart = i + 1;
      continue;
    }
    if (isUnicodeControlOrFormat(code)) {
      resetEmojiContext();
      if (i > chunkStart) out += raw.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    const emoji = isEmojiOrSymbolCodePoint(code);
    prevIsEmojiBase = emoji;
    prevCanJoinZwj = emoji;
    prevIsKeycapBase = isKeycapBase(code);
  }
  const cleaned =
    chunkStart === 0 ? raw : chunkStart < raw.length ? out + raw.slice(chunkStart) : out;
  return safeNormalizeNfc(cleaned);
}

/**
 * Strict fail-closed tenant and userId binding check (#11426): trims and lowercases both
 * `userId` and `session.boundUserId()` and fails closed whenever either is null, empty,
 * whitespace-only, or mismatched.
 */
export function isStrictChatRecapTenantMatch(
  cur: ReturnType<typeof session.state>,
  bound: string | null | undefined,
  serverUrl: string,
  orgSlug: string,
  userId: string | null | undefined,
): boolean {
  const normalizedServerUrl = typeof serverUrl === 'string' ? serverUrl.trim() : '';
  const normalizedOrgSlug = typeof orgSlug === 'string' ? orgSlug.trim() : '';
  const normalizedUserId = typeof userId === 'string' ? userId.trim().toLowerCase() : '';
  const normalizedBound = typeof bound === 'string' ? bound.trim().toLowerCase() : '';
  if (
    normalizedServerUrl.length === 0 ||
    normalizedOrgSlug.length === 0 ||
    normalizedUserId.length === 0 ||
    normalizedBound.length === 0
  ) {
    return false;
  }
  return (
    cur.status === 'active' &&
    cur.serverUrl === serverUrl &&
    cur.orgSlug === orgSlug &&
    normalizedBound === normalizedUserId
  );
}

/**
 * Hermes-safe single-line title sanitizer for OS share sheet titles: strips controls, BiDi
 * overrides, lone surrogates, and invisible fillers, collapses whitespace, and NFC-normalizes.
 */
export function sanitizeChatRecapTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  const cleaned = scrubHermesText(raw, false, true).replace(/\s+/g, ' ').trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Hermes-safe multi-line draft sanitizer for Copy/Share actions: strips controls, BiDi
 * overrides, lone surrogates, and invisible fillers while preserving intentional line breaks.
 * Returns empty string for invisible-only or whitespace-only drafts.
 */
export function sanitizeChatRecapDraftForAction(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  return scrubHermesText(raw, true, true).trim();
}

/**
 * Hermes-safe cleaner for Vy chat-recap lines: scrubs each line and drops lines that become
 * empty so invisible-only Vy outputs cannot overwrite or taint the recap draft.
 */
export function sanitizeVyRecapLines(lines: readonly unknown[] | null | undefined): string[] {
  if (!Array.isArray(lines) || lines.length === 0) return [];
  const out: string[] = [];
  for (const rawLine of lines) {
    if (typeof rawLine !== 'string' || rawLine.length === 0) continue;
    const cleaned = scrubHermesText(rawLine, false, true).replace(/\s+/g, ' ').trim();
    if (cleaned.length > 0) {
      out.push(cleaned);
    }
  }
  return out;
}

/**
 * Validates `estimate.inputTokens` and `estimate.outputTokens` as finite non-negative numbers
 * and returns their finite sum, or `null` when either input is missing, negative, or non-finite.
 */
export function safeEstimateTotalTokens(
  estimate: { inputTokens: unknown; outputTokens: unknown } | null | undefined,
): number | null {
  if (!estimate || typeof estimate !== 'object') return null;
  const { inputTokens, outputTokens } = estimate;
  if (
    typeof inputTokens !== 'number' ||
    !Number.isFinite(inputTokens) ||
    inputTokens < 0 ||
    typeof outputTokens !== 'number' ||
    !Number.isFinite(outputTokens) ||
    outputTokens < 0
  ) {
    return null;
  }
  const total = inputTokens + outputTokens;
  if (!Number.isFinite(total) || total < 0) {
    return null;
  }
  return Object.is(total, -0) ? 0 : total;
}

/**
 * Validates `retryAfterSeconds` as a finite positive number and returns `String(Math.ceil(n))`,
 * or `null` when invalid or non-positive so callers fall back to a generic rate-limited error.
 */
export function formatChatRecapRetrySeconds(retryAfterSeconds: unknown): string | null {
  if (
    typeof retryAfterSeconds !== 'number' ||
    !Number.isFinite(retryAfterSeconds) ||
    retryAfterSeconds <= 0
  ) {
    return null;
  }
  const rounded = Math.ceil(retryAfterSeconds);
  if (!Number.isFinite(rounded) || rounded <= 0) {
    return null;
  }
  return String(rounded);
}

function matchesReadableTenant(
  cur: ReturnType<typeof session.state>,
  bound: string | null,
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
): boolean {
  return isStrictChatRecapTenantMatch(cur, bound, serverUrl, orgSlug, userId);
}

function formatChatRecapActionError(outcome: {
  reason: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
}): string {
  if (outcome.reason === 'rate-limited' || outcome.reason === 'chat-recap-busy') {
    const seconds = formatChatRecapRetrySeconds(outcome.retryAfterSeconds);
    if (seconds !== null) {
      return t('meetings.detail.error.rateLimitedWait', { seconds });
    }
  }
  return t(safeMeetingErrorKey(outcome.reason));
}

export function formatNumberForLocale(value: number, locale: Locale): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return '0';
  }
  const safeValue = Object.is(value, -0) ? 0 : value;
  try {
    return new Intl.NumberFormat(locale === 'vi' ? 'vi-VN' : 'en-US').format(safeValue);
  } catch {
    return String(safeValue);
  }
}

export function ChatRecapModal(props: ChatRecapModalProps) {
  const {
    visible,
    meetingId,
    meetingTitle,
    heldAtLabel,
    results,
    orgMembers,
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    aiEnabled,
    isReadOnly,
    accessRevoked,
    resultsRestricted,
    sharePort,
    onClose,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;

  const [shorter, setShorter] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [hasUserEdited, setHasUserEdited] = useState(false);
  const [recapSource, setRecapSource] = useState<RecapSource>('deterministic');
  const [vyAnswer, setVyAnswer] = useState<MeetingChatRecapAnswer | null>(null);
  const [vyShorter, setVyShorter] = useState<boolean | null>(null);
  const [vyLoading, setVyLoading] = useState(false);
  const [vyError, setVyError] = useState<string | null>(null);
  const [writeBlockedReason, setWriteBlockedReason] = useState<'redacted' | 'not_published' | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyShareMode, setCopyShareMode] = useState<'copy' | 'share' | null>(null);
  const [retryingStatus, setRetryingStatus] = useState(false);
  const [sessionInvalidated, setSessionInvalidated] = useState(false);
  const [shareFeedback, setShareFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const copyShareBusyRef = useRef(false);
  const retryActingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const copyShareSeqRef = useRef(0);
  const copyShareLockSeqRef = useRef(0);
  const retrySeqRef = useRef(0);
  const scopeRef = useRef(currentScope);
  const visibleRef = useRef(visible);
  const accessRevokedRef = useRef(accessRevoked);
  const resultsRestrictedRef = useRef(resultsRestricted);
  const aiEnabledRef = useRef(aiEnabled);
  const isReadOnlyRef = useRef(isReadOnly);
  const onCloseRef = useRef(onClose);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actingRef.current = false;
      copyShareBusyRef.current = false;
      retryActingRef.current = false;
      requestSeqRef.current += 1;
      copyShareSeqRef.current += 1;
      copyShareLockSeqRef.current += 1;
      retrySeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
  }, [currentScope]);

  useEffect(() => {
    visibleRef.current = visible;
    accessRevokedRef.current = accessRevoked;
    resultsRestrictedRef.current = resultsRestricted;
    aiEnabledRef.current = aiEnabled;
    isReadOnlyRef.current = isReadOnly;
  }, [visible, accessRevoked, resultsRestricted, aiEnabled, isReadOnly]);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
  }, [onScopeRevoked]);

  useEffect(() => {
    onMeetingNotFoundRef.current = onMeetingNotFound;
  }, [onMeetingNotFound]);

  const deterministicFull = useMemo(
    () =>
      buildDeterministicChatRecap({
        title: meetingTitle,
        heldAtLabel,
        results,
        orgMembers,
        locale,
        shorter: false,
      }),
    [meetingTitle, heldAtLabel, results, orgMembers, locale],
  );

  const deterministic = useMemo(
    () =>
      shorter
        ? buildDeterministicChatRecap({
            title: meetingTitle,
            heldAtLabel,
            results,
            orgMembers,
            locale,
            shorter: true,
          })
        : deterministicFull,
    [shorter, deterministicFull, meetingTitle, heldAtLabel, results, orgMembers, locale],
  );

  const deterministicFullRef = useRef(deterministicFull);

  useEffect(() => {
    deterministicFullRef.current = deterministicFull;
  }, [deterministicFull]);

  const statusQueryKey = useMemo(
    () => ['meetings', 'chat-recap-status', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  // Full clean reset on modal open/close or server/org/user/meeting switch.
  useEffect(() => {
    actingRef.current = false;
    copyShareBusyRef.current = false;
    retryActingRef.current = false;
    requestSeqRef.current += 1;
    copyShareSeqRef.current += 1;
    copyShareLockSeqRef.current += 1;
    retrySeqRef.current += 1;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    setSessionInvalidated(false);
    setShorter(false);
    setHasUserEdited(false);
    setRecapSource('deterministic');
    setVyAnswer(null);
    setVyShorter(null);
    setVyLoading(false);
    setVyError(null);
    setWriteBlockedReason(null);
    setCopied(false);
    setShareFeedback(null);
    setCopyShareMode(null);
    setRetryingStatus(false);
    const initial = deterministicFullRef.current;
    const canSeed =
      visible &&
      !accessRevokedRef.current &&
      !resultsRestrictedRef.current &&
      matchesReadableTenant(session.state(), session.boundUserId(), serverUrl, orgSlug, userId);
    setDraftText(canSeed && initial.ready ? initial.text : '');
  }, [visible, currentScope, serverUrl, orgSlug, userId]);

  // Keep unedited deterministic preview synced if orgMembers or results refresh while open.
  useEffect(() => {
    if (
      !visible ||
      sessionInvalidated ||
      accessRevoked ||
      resultsRestricted ||
      hasUserEdited ||
      recapSource !== 'deterministic' ||
      !matchesReadableTenant(session.state(), session.boundUserId(), serverUrl, orgSlug, userId)
    ) {
      return;
    }
    setDraftText(deterministic.ready ? deterministic.text : '');
  }, [
    visible,
    sessionInvalidated,
    accessRevoked,
    resultsRestricted,
    hasUserEdited,
    recapSource,
    deterministic.ready,
    deterministic.text,
    serverUrl,
    orgSlug,
    userId,
  ]);

  // Wipe draft/Vy state if access is revoked or results become restricted while open.
  useEffect(() => {
    if (!accessRevoked && !resultsRestricted) return;
    actingRef.current = false;
    copyShareBusyRef.current = false;
    retryActingRef.current = false;
    requestSeqRef.current += 1;
    copyShareSeqRef.current += 1;
    copyShareLockSeqRef.current += 1;
    retrySeqRef.current += 1;
    setDraftText('');
    setHasUserEdited(false);
    setRecapSource('deterministic');
    setVyAnswer(null);
    setVyShorter(null);
    setVyLoading(false);
    setVyError(null);
    setWriteBlockedReason(null);
    setCopied(false);
    setShareFeedback(null);
    setCopyShareMode(null);
    setRetryingStatus(false);
    if (typeof qc.cancelQueries === 'function') {
      try {
        void Promise.resolve(qc.cancelQueries({ queryKey: statusQueryKey, exact: true })).catch(
          () => undefined,
        );
      } catch {
        // Never block revocation/restriction teardown on query cancel failures.
      }
    }
    qc.removeQueries({ queryKey: statusQueryKey, exact: true });
  }, [accessRevoked, resultsRestricted, statusQueryKey, qc]);

  // Cancel in-flight Vy and status retry when AI turns off or device enters offline read-only mode.
  useEffect(() => {
    if (aiEnabled && !isReadOnly) return;
    actingRef.current = false;
    retryActingRef.current = false;
    requestSeqRef.current += 1;
    retrySeqRef.current += 1;
    setVyLoading(false);
    setRetryingStatus(false);
    if (!aiEnabled) {
      setVyError(null);
    }
  }, [aiEnabled, isReadOnly]);

  // Close modal and wipe state immediately if tenant/account session changes; cancel in-flight Vy if device goes offline.
  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      const sameReadableTenant =
        !epochChanged &&
        matchesReadableTenant(cur, bound, serverUrl, orgSlug, userId);
      if (!sameReadableTenant) {
        actingRef.current = false;
        copyShareBusyRef.current = false;
        retryActingRef.current = false;
        requestSeqRef.current += 1;
        copyShareSeqRef.current += 1;
        copyShareLockSeqRef.current += 1;
        retrySeqRef.current += 1;
        revokedErrRef.current = null;
        notFoundErrRef.current = null;
        if (typeof qc.cancelQueries === 'function') {
          try {
            void Promise.resolve(
              qc.cancelQueries({ queryKey: ['meetings', 'chat-recap-status'] }),
            ).catch(() => undefined);
          } catch {
            // Never block teardown on query cancel failures.
          }
        }
        qc.removeQueries({ queryKey: statusQueryKey, exact: true });
        qc.removeQueries({ queryKey: ['meetings', 'chat-recap-status'] });
        if (mountedRef.current) {
          setSessionInvalidated(true);
          setShorter(false);
          setDraftText('');
          setHasUserEdited(false);
          setRecapSource('deterministic');
          setVyAnswer(null);
          setVyShorter(null);
          setVyLoading(false);
          setVyError(null);
          setWriteBlockedReason(null);
          setCopied(false);
          setShareFeedback(null);
          setCopyShareMode(null);
          setRetryingStatus(false);
          if (visibleRef.current) {
            onCloseRef.current();
          }
        }
        return;
      }
      if (cur.status === 'active' && cur.readOnly) {
        actingRef.current = false;
        retryActingRef.current = false;
        requestSeqRef.current += 1;
        retrySeqRef.current += 1;
        if (mountedRef.current) {
          setVyLoading(false);
          setRetryingStatus(false);
        }
      }
    });
  }, [serverUrl, orgSlug, userId, statusQueryKey, qc]);

  const sessionReadable =
    !sessionInvalidated &&
    matchesReadableTenant(session.state(), session.boundUserId(), serverUrl, orgSlug, userId);

  const canCallVy =
    sessionReadable &&
    !accessRevoked &&
    canRequestVyChatRecap({
      role,
      aiEnabled,
      isReadOnly,
      accessRevoked,
      resultsRestricted,
      results,
    });

  function isSameReadableTenantEpoch(startEpoch: number): boolean {
    return (
      meetingsCache.epoch() === startEpoch &&
      matchesReadableTenant(session.state(), session.boundUserId(), serverUrl, orgSlug, userId)
    );
  }

  function isSameOnlineTenantEpoch(startEpoch: number): boolean {
    const cur = session.state();
    return cur.status === 'active' && !cur.readOnly && isSameReadableTenantEpoch(startEpoch);
  }

  // Audited read (`meetings.chatRecap.status`): strictly lazy (only when modal is visible AND AI/online/eligible).
  const statusQuery = useQuery<MeetingChatRecapStatus, QueryReasonError>({
    queryKey: statusQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const startScope = currentScope;
      const startStatusSeq = retrySeqRef.current;
      if (
        signal.aborted ||
        !mountedRef.current ||
        !visibleRef.current ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      const outcome = await loadMeetingChatRecapStatus(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              !signal.aborted &&
              mountedRef.current &&
              visibleRef.current &&
              scopeRef.current === startScope &&
              retrySeqRef.current === startStatusSeq &&
              isSameOnlineTenantEpoch(startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          role,
          aiEnabled,
          accessRevoked,
        },
      );
      if (
        signal.aborted ||
        !mountedRef.current ||
        !visibleRef.current ||
        scopeRef.current !== startScope ||
        retrySeqRef.current !== startStatusSeq ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          epoch: startEpoch,
          scope: startScope,
        });
      }
      return outcome.value;
    },
    enabled: visible && canCallVy,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const err = statusQuery.error;
    if (!err || err.message === 'stale-session') {
      revokedErrRef.current = null;
      notFoundErrRef.current = null;
      return;
    }
    if (err.reason !== 'module-disabled' && err.reason !== 'auth') {
      revokedErrRef.current = null;
    }
    if (err.reason !== 'not-found') {
      notFoundErrRef.current = null;
    }
    if (!visible || !canCallVy) {
      return;
    }
    if (err.scope && err.scope !== scopeRef.current) {
      return;
    }
    const errEpoch = typeof err.epoch === 'number' ? err.epoch : meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(errEpoch)) {
      return;
    }
    if (err.reason === 'module-disabled' || err.reason === 'auth') {
      if (revokedErrRef.current !== err) {
        revokedErrRef.current = err;
        qc.removeQueries({ queryKey: statusQueryKey, exact: true });
        onCloseRef.current();
        onScopeRevokedRef.current();
      }
      return;
    }
    if (err.reason === 'not-found') {
      if (notFoundErrRef.current !== err) {
        notFoundErrRef.current = err;
        qc.removeQueries({ queryKey: statusQueryKey, exact: true });
        onCloseRef.current();
        onMeetingNotFoundRef.current();
      }
    }
  }, [statusQuery.error, visible, canCallVy, serverUrl, orgSlug, userId, statusQueryKey, qc]);

  const normalizedMeetingId = meetingId.trim().toLowerCase();
  const serverStatus =
    canCallVy &&
    statusQuery.data &&
    (!statusQuery.data.meetingId || statusQuery.data.meetingId.trim().toLowerCase() === normalizedMeetingId)
      ? statusQuery.data
      : undefined;
  const serverBlockedReason =
    serverStatus &&
    !serverStatus.ready &&
    (serverStatus.notReadyReason === 'redacted' || serverStatus.notReadyReason === 'not_published')
      ? serverStatus.notReadyReason
      : null;

  const effectiveBlockedReason =
    writeBlockedReason ?? serverBlockedReason ?? (!deterministic.ready ? deterministic.notReadyReason : null);
  const canReadRecap = sessionReadable && !accessRevoked && !resultsRestricted;
  const sanitizedDraftForAction = useMemo(
    () => sanitizeChatRecapDraftForAction(draftText),
    [draftText],
  );
  const canShareRecap =
    canReadRecap &&
    effectiveBlockedReason === null &&
    sanitizedDraftForAction.length > 0;

  function blockedBannerText(): string | null {
    switch (effectiveBlockedReason) {
      case 'redacted':
        return t('meetings.detail.chatRecap.blockedRedacted');
      case 'not_published':
        return t('meetings.detail.chatRecap.blockedNotPublished');
      case 'unreviewed_tainted':
        return t('meetings.detail.chatRecap.blockedUnreviewed');
      case 'empty':
        return t('meetings.detail.chatRecap.blockedEmpty');
      default:
        return null;
    }
  }

  function handleRequestClose() {
    actingRef.current = false;
    copyShareBusyRef.current = false;
    retryActingRef.current = false;
    requestSeqRef.current += 1;
    copyShareSeqRef.current += 1;
    copyShareLockSeqRef.current += 1;
    retrySeqRef.current += 1;
    if (mountedRef.current) {
      setVyLoading(false);
      setCopyShareMode(null);
      setRetryingStatus(false);
    }
    onClose();
  }

  function handleSelectLength(nextShorter: boolean) {
    if (
      !canReadRecap ||
      accessRevokedRef.current ||
      resultsRestrictedRef.current ||
      !matchesReadableTenant(session.state(), session.boundUserId(), serverUrl, orgSlug, userId) ||
      vyLoading ||
      actingRef.current ||
      copyShareBusyRef.current ||
      copyShareMode !== null ||
      nextShorter === shorter
    ) {
      return;
    }
    copyShareSeqRef.current += 1;
    setShorter(nextShorter);
    setCopied(false);
    setShareFeedback(null);
    if (recapSource === 'deterministic') {
      const rebuilt = buildDeterministicChatRecap({
        title: meetingTitle,
        heldAtLabel,
        results,
        orgMembers,
        locale,
        shorter: nextShorter,
      });
      setDraftText(rebuilt.ready ? rebuilt.text : '');
      setHasUserEdited(false);
    }
  }

  function handleResetDeterministic() {
    if (
      !canReadRecap ||
      accessRevokedRef.current ||
      resultsRestrictedRef.current ||
      !matchesReadableTenant(session.state(), session.boundUserId(), serverUrl, orgSlug, userId) ||
      vyLoading ||
      actingRef.current ||
      copyShareBusyRef.current ||
      copyShareMode !== null
    ) {
      return;
    }
    copyShareSeqRef.current += 1;
    const rebuilt = buildDeterministicChatRecap({
      title: meetingTitle,
      heldAtLabel,
      results,
      orgMembers,
      locale,
      shorter,
    });
    setRecapSource('deterministic');
    setHasUserEdited(false);
    setCopied(false);
    setShareFeedback(null);
    setDraftText(rebuilt.ready ? rebuilt.text : '');
  }

  async function handleCopyRecap() {
    const cleaned = sanitizeChatRecapDraftForAction(draftText);
    if (
      !visible ||
      !visibleRef.current ||
      vyLoading ||
      actingRef.current ||
      copyShareBusyRef.current ||
      !canShareRecap ||
      cleaned.length === 0
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    if (!isSameReadableTenantEpoch(startEpoch)) {
      return;
    }
    const activeScope = currentScope;
    const seq = ++copyShareSeqRef.current;
    const lockSeq = ++copyShareLockSeqRef.current;
    copyShareBusyRef.current = true;
    setCopyShareMode('copy');

    const isStillValid = () =>
      mountedRef.current &&
      visibleRef.current &&
      !actingRef.current &&
      scopeRef.current === activeScope &&
      copyShareSeqRef.current === seq &&
      !accessRevokedRef.current &&
      !resultsRestrictedRef.current &&
      isSameReadableTenantEpoch(startEpoch);

    try {
      const ok = await sharePort.copyText(cleaned);
      if (!isStillValid()) {
        return;
      }
      setCopied(ok);
      setShareFeedback(
        ok
          ? { tone: 'info', text: t('meetings.detail.chatRecap.copiedSuccess') }
          : { tone: 'danger', text: t('meetings.detail.chatRecap.copyError') },
      );
    } catch {
      if (isStillValid()) {
        setCopied(false);
        setShareFeedback({ tone: 'danger', text: t('meetings.detail.chatRecap.copyError') });
      }
    } finally {
      if (scopeRef.current === activeScope && copyShareLockSeqRef.current === lockSeq) {
        copyShareBusyRef.current = false;
        if (mountedRef.current) {
          setCopyShareMode(null);
        }
      }
    }
  }

  async function handleShareRecap() {
    const cleaned = sanitizeChatRecapDraftForAction(draftText);
    if (
      !visible ||
      !visibleRef.current ||
      vyLoading ||
      actingRef.current ||
      copyShareBusyRef.current ||
      !canShareRecap ||
      cleaned.length === 0
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    if (!isSameReadableTenantEpoch(startEpoch)) {
      return;
    }
    const activeScope = currentScope;
    const seq = ++copyShareSeqRef.current;
    const lockSeq = ++copyShareLockSeqRef.current;
    copyShareBusyRef.current = true;
    setCopyShareMode('share');

    const isStillValid = () =>
      mountedRef.current &&
      visibleRef.current &&
      !actingRef.current &&
      scopeRef.current === activeScope &&
      copyShareSeqRef.current === seq &&
      !accessRevokedRef.current &&
      !resultsRestrictedRef.current &&
      isSameReadableTenantEpoch(startEpoch);

    try {
      const result = await sharePort.shareText({
        title: sanitizeChatRecapTitle(meetingTitle),
        message: cleaned,
      });
      if (!isStillValid()) {
        return;
      }
      if (result === 'shared') {
        setShareFeedback({ tone: 'info', text: t('meetings.detail.chatRecap.sharedSuccess') });
      } else if (result === 'dismissed') {
        setShareFeedback(null);
      } else {
        setShareFeedback({ tone: 'danger', text: t('meetings.detail.chatRecap.shareUnavailable') });
      }
    } catch {
      if (isStillValid()) {
        setShareFeedback({ tone: 'danger', text: t('meetings.detail.chatRecap.shareUnavailable') });
      }
    } finally {
      if (scopeRef.current === activeScope && copyShareLockSeqRef.current === lockSeq) {
        copyShareBusyRef.current = false;
        if (mountedRef.current) {
          setCopyShareMode(null);
        }
      }
    }
  }

  async function handleRetryStatus() {
    if (
      !visible ||
      !visibleRef.current ||
      !canCallVy ||
      statusQuery.isFetching ||
      retryActingRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(startEpoch)) {
      return;
    }
    const activeScope = currentScope;
    const seq = ++retrySeqRef.current;
    retryActingRef.current = true;
    setRetryingStatus(true);
    try {
      await statusQuery.refetch();
    } catch {
      // Query errors are surfaced through statusQuery.error.
    } finally {
      if (scopeRef.current === activeScope && retrySeqRef.current === seq) {
        retryActingRef.current = false;
        if (mountedRef.current) {
          setRetryingStatus(false);
        }
      }
    }
  }

  async function handleAskVyRewrite() {
    if (
      !visible ||
      !visibleRef.current ||
      !canCallVy ||
      vyLoading ||
      actingRef.current ||
      copyShareBusyRef.current ||
      copyShareMode !== null ||
      !serverStatus?.ready ||
      !serverStatus.available
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(startEpoch)) {
      return;
    }
    const activeScope = currentScope;
    const seq = ++requestSeqRef.current;
    copyShareSeqRef.current += 1;
    const requestedShorter = shorter;
    const hadUserEdits = hasUserEdited && sanitizeChatRecapDraftForAction(draftText).length > 0;
    actingRef.current = true;
    setVyLoading(true);
    setVyError(null);
    setCopied(false);
    setShareFeedback(null);

    try {
      const outcome = await writeMeetingChatRecap(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              mountedRef.current &&
              visibleRef.current &&
              scopeRef.current === activeScope &&
              requestSeqRef.current === seq &&
              isSameOnlineTenantEpoch(startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          shorter: requestedShorter,
          role,
          aiEnabled,
          accessRevoked,
        },
      );
      if (
        !mountedRef.current ||
        !visibleRef.current ||
        scopeRef.current !== activeScope ||
        requestSeqRef.current !== seq ||
        accessRevokedRef.current ||
        resultsRestrictedRef.current ||
        !aiEnabledRef.current ||
        isReadOnlyRef.current ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          qc.removeQueries({ queryKey: statusQueryKey, exact: true });
          onCloseRef.current();
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          qc.removeQueries({ queryKey: statusQueryKey, exact: true });
          onCloseRef.current();
          onMeetingNotFoundRef.current();
          return;
        }
        if (outcome.reason === 'chat-recap-redacted' || outcome.reason === 'chat-recap-not-published') {
          setWriteBlockedReason(outcome.reason === 'chat-recap-redacted' ? 'redacted' : 'not_published');
          setRecapSource('deterministic');
          setVyAnswer(null);
          setVyShorter(null);
          setVyError(null);
          setHasUserEdited(false);
          setDraftText('');
          qc.removeQueries({ queryKey: statusQueryKey, exact: true });
          return;
        }
        if (
          outcome.reason === 'ai-budget' ||
          outcome.reason === 'ai-stopped' ||
          outcome.reason === 'chat-recap-off' ||
          outcome.reason === 'vy-not-allowed'
        ) {
          void qc.invalidateQueries({ queryKey: statusQueryKey, exact: true });
        }
        setVyError(formatChatRecapActionError(outcome));
        return;
      }

      const answer = outcome.value;
      const cleanVyLines = answer.state === 'written' ? sanitizeVyRecapLines(answer.lines) : [];
      const sanitizedAnswer: MeetingChatRecapAnswer =
        answer.state === 'written' && cleanVyLines.length === 0
          ? { ...answer, state: 'fallback', lines: [] }
          : answer.state === 'written'
            ? { ...answer, lines: cleanVyLines }
            : answer;
      setVyAnswer(sanitizedAnswer);
      if (answer.errorCode === 'AI_BUDGET_EXHAUSTED' || answer.errorCode === 'AI_STOPPED') {
        void qc.invalidateQueries({ queryKey: statusQueryKey, exact: true });
      }
      if (sanitizedAnswer.state === 'written' && cleanVyLines.length > 0) {
        setRecapSource('vy');
        setVyShorter(requestedShorter);
        setHasUserEdited(false);
        setDraftText(cleanVyLines.join('\n'));
      } else if (!hadUserEdits) {
        setRecapSource('deterministic');
        setVyShorter(null);
        setHasUserEdited(false);
        const rebuilt = buildDeterministicChatRecap({
          title: meetingTitle,
          heldAtLabel,
          results,
          orgMembers,
          locale,
          shorter: requestedShorter,
        });
        setDraftText(rebuilt.ready ? rebuilt.text : '');
      }
    } catch {
      if (
        mountedRef.current &&
        visibleRef.current &&
        scopeRef.current === activeScope &&
        requestSeqRef.current === seq &&
        !accessRevokedRef.current &&
        !resultsRestrictedRef.current &&
        aiEnabledRef.current &&
        !isReadOnlyRef.current &&
        isSameOnlineTenantEpoch(startEpoch)
      ) {
        setVyError(t('meetings.detail.chatRecap.codes.default'));
      }
    } finally {
      if (scopeRef.current === activeScope && requestSeqRef.current === seq) {
        actingRef.current = false;
        if (mountedRef.current) {
          setVyLoading(false);
        }
      }
    }
  }

  const estimate = serverStatus?.estimate ?? null;
  const estimateTotalTokens = safeEstimateTotalTokens(estimate);
  const formattedCost = estimate ? formatAskEstimateCost(estimate.cost, locale) : null;
  const blockedVyKey = serverStatus ? chatRecapBlockedReasonKey(serverStatus.reason) : null;
  const blockedMessage = blockedBannerText();
  const isVyOutOfSync = recapSource === 'vy' && vyShorter !== null && vyShorter !== shorter;
  const retryBusy = statusQuery.isFetching || retryingStatus;
  const copyShareBusy = copyShareMode !== null;
  const draftControlsBusy = vyLoading || copyShareBusy;
  const draftControlsDisabled = draftControlsBusy || !canReadRecap;

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={handleRequestClose}
    >
      <View style={[styles.scrollContainer, { backgroundColor: palette.background }]}>
        <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
          <View style={styles.row}>
            <View style={{ flex: 1 }}>
              <Title>{t('meetings.detail.chatRecap.modalTitle')}</Title>
            </View>
            <LinkButton
              label={t('meetings.detail.chatRecap.close')}
              onPress={handleRequestClose}
            />
          </View>

          <Body tone="muted">{t('meetings.detail.chatRecap.modalSubtitle')}</Body>

          {blockedMessage ? (
            <Banner tone="warn" accessibilityRole="alert" accessibilityLiveRegion="assertive">
              <Body tone="warning">{blockedMessage}</Body>
            </Banner>
          ) : (
            <>
              <View style={{ gap: 8 }}>
                <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                  {t('meetings.detail.chatRecap.lengthLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t('meetings.detail.chatRecap.lengthFull')}
                    accessibilityState={{ selected: !shorter, disabled: draftControlsDisabled }}
                    disabled={draftControlsDisabled}
                    onPress={() => handleSelectLength(false)}
                    style={[
                      styles.secondaryButton,
                      {
                        backgroundColor: !shorter ? palette.badgeBg : palette.surface,
                        borderColor: !shorter ? palette.primary : palette.border,
                        opacity: draftControlsDisabled ? 0.55 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.buttonText,
                        { color: !shorter ? palette.badgeText : palette.text },
                      ]}
                    >
                      {t('meetings.detail.chatRecap.lengthFull')}
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t('meetings.detail.chatRecap.lengthShorter')}
                    accessibilityState={{ selected: shorter, disabled: draftControlsDisabled }}
                    disabled={draftControlsDisabled}
                    onPress={() => handleSelectLength(true)}
                    style={[
                      styles.secondaryButton,
                      {
                        backgroundColor: shorter ? palette.badgeBg : palette.surface,
                        borderColor: shorter ? palette.primary : palette.border,
                        opacity: draftControlsDisabled ? 0.55 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.buttonText,
                        { color: shorter ? palette.badgeText : palette.text },
                      ]}
                    >
                      {t('meetings.detail.chatRecap.lengthShorter')}
                    </Text>
                  </Pressable>
                </View>
              </View>

              {recapSource === 'vy' ? (
                <Banner tone="warn" accessibilityLiveRegion="polite">
                  <Badge label={t('meetings.detail.chatRecap.vyBadge')} tone="warn" />
                  <Body tone="warning">{t('meetings.detail.chatRecap.vyTaintedNotice')}</Body>
                  {isVyOutOfSync ? (
                    <Body tone="muted">{t('meetings.detail.chatRecap.vyLengthOutOfSync')}</Body>
                  ) : null}
                </Banner>
              ) : (
                <View style={{ gap: 6 }}>
                  <Badge label={t('meetings.detail.chatRecap.codeBuiltBadge')} tone="info" />
                  <Body tone="muted">{t('meetings.detail.chatRecap.codeBuiltNote')}</Body>
                  {deterministic.totalBulletCount > deterministic.shownBulletCount ? (
                    <Body tone="muted">
                      {t('meetings.detail.chatRecap.cutNote', {
                        shown: String(deterministic.shownBulletCount),
                        total: String(deterministic.totalBulletCount),
                      })}
                    </Body>
                  ) : null}
                  {deterministic.omittedContactCount > 0 ? (
                    <Body tone="muted">
                      {t('meetings.detail.chatRecap.omittedContactNote', {
                        count: String(deterministic.omittedContactCount),
                      })}
                    </Body>
                  ) : null}
                </View>
              )}

              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                  {t('meetings.detail.chatRecap.previewLabel')}
                </Text>
                <TextInput
                  multiline
                  editable={!vyLoading && canReadRecap}
                  value={draftText}
                  onChangeText={(next) => {
                    if (
                      !canReadRecap ||
                      accessRevokedRef.current ||
                      resultsRestrictedRef.current ||
                      !matchesReadableTenant(
                        session.state(),
                        session.boundUserId(),
                        serverUrl,
                        orgSlug,
                        userId,
                      ) ||
                      vyLoading ||
                      actingRef.current
                    ) {
                      return;
                    }
                    copyShareSeqRef.current += 1;
                    setDraftText(next);
                    setHasUserEdited(true);
                    setCopied(false);
                    setShareFeedback(null);
                  }}
                  placeholder={t('meetings.detail.chatRecap.previewPlaceholder')}
                  placeholderTextColor={palette.muted}
                  accessibilityLabel={t('meetings.detail.chatRecap.previewA11y')}
                  textAlignVertical="top"
                  style={[
                    styles.input,
                    {
                      minHeight: 168,
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                    },
                  ]}
                />
                {hasUserEdited || recapSource === 'vy' ? (
                  <View style={{ alignSelf: 'flex-start' }}>
                    <LinkButton
                      label={t('meetings.detail.chatRecap.resetDeterministic')}
                      onPress={handleResetDeterministic}
                      disabled={draftControlsDisabled}
                    />
                  </View>
                ) : null}
              </View>

              <View style={styles.actionsRow}>
                <PrimaryButton
                  label={t('meetings.detail.chatRecap.shareButton')}
                  accessibilityLabel={t('meetings.detail.chatRecap.shareButtonA11y')}
                  onPress={() => void handleShareRecap()}
                  busy={copyShareMode === 'share'}
                  disabled={!canShareRecap || vyLoading || copyShareMode !== null}
                />
                <SecondaryButton
                  label={
                    copied
                      ? t('meetings.detail.chatRecap.copiedButton')
                      : t('meetings.detail.chatRecap.copyButton')
                  }
                  onPress={() => void handleCopyRecap()}
                  busy={copyShareMode === 'copy'}
                  disabled={!canShareRecap || vyLoading || copyShareMode !== null}
                />
              </View>

              {shareFeedback ? (
                <Banner
                  tone={shareFeedback.tone === 'danger' ? 'danger' : 'info'}
                  accessibilityRole={shareFeedback.tone === 'danger' ? 'alert' : 'summary'}
                  accessibilityLiveRegion={shareFeedback.tone === 'danger' ? 'assertive' : 'polite'}
                >
                  <Body tone={shareFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                    {shareFeedback.text}
                  </Body>
                </Banner>
              ) : null}

              <View
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
                ]}
              >
                <SectionHeading>{t('meetings.detail.chatRecap.vyHeading')}</SectionHeading>

                {!aiEnabled ? (
                  <Body tone="muted">{t('meetings.detail.chatRecap.aiOffNote')}</Body>
                ) : isReadOnly ? (
                  <Body tone="muted">{t('meetings.detail.chatRecap.offlineNote')}</Body>
                ) : role === 'viewer' ? (
                  <Body tone="muted">{t('meetings.detail.chatRecap.viewerNote')}</Body>
                ) : !canCallVy ? (
                  <Body tone="muted">{t('meetings.detail.chatRecap.vyEmptyNote')}</Body>
                ) : statusQuery.isPending || (statusQuery.isFetching && !statusQuery.data) ? (
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                    <ActivityIndicator color={palette.primary} />
                    <Body tone="muted">{t('meetings.detail.chatRecap.vyStatusLoading')}</Body>
                  </View>
                ) : statusQuery.error && statusQuery.error.message !== 'stale-session' ? (
                  <View style={{ gap: 8 }}>
                    <Banner tone="danger" accessibilityRole="alert" accessibilityLiveRegion="assertive">
                      <Body tone="danger">
                        {formatChatRecapActionError({
                          reason: statusQuery.error.reason ?? 'refused',
                          retryAfterSeconds: statusQuery.error.retryAfterSeconds ?? null,
                        })}
                      </Body>
                    </Banner>
                    <View style={{ alignSelf: 'flex-start' }}>
                      <SecondaryButton
                        label={t('meetings.prep.retry')}
                        busy={retryBusy}
                        disabled={retryBusy}
                        onPress={() => void handleRetryStatus()}
                      />
                    </View>
                  </View>
                ) : statusQuery.error && statusQuery.error.message === 'stale-session' ? (
                  <View style={{ alignSelf: 'flex-start' }}>
                    <SecondaryButton
                      label={t('meetings.prep.retry')}
                      busy={retryBusy}
                      disabled={retryBusy}
                      onPress={() => void handleRetryStatus()}
                    />
                  </View>
                ) : serverStatus && !serverStatus.ready ? (
                  <Body tone="muted">{t('meetings.detail.chatRecap.vyEmptyNote')}</Body>
                ) : serverStatus?.ready && serverStatus.available ? (
                  <View style={{ gap: 8 }}>
                    <View style={{ alignSelf: 'flex-start' }}>
                      <SecondaryButton
                        label={
                          vyLoading
                            ? t('meetings.detail.chatRecap.vyLoading')
                            : vyAnswer
                              ? t('meetings.detail.chatRecap.vyAgainButton')
                              : t('meetings.detail.chatRecap.vyButton')
                        }
                        busy={vyLoading}
                        disabled={draftControlsBusy}
                        onPress={() => void handleAskVyRewrite()}
                      />
                    </View>
                    {estimateTotalTokens !== null ? (
                      <Body tone="muted">
                        {formattedCost
                          ? t('meetings.detail.chatRecap.vyEstimateCost', {
                              tokens: formatNumberForLocale(estimateTotalTokens, locale),
                              cost: formattedCost,
                            })
                          : t('meetings.detail.chatRecap.vyEstimateTokens', {
                              tokens: formatNumberForLocale(estimateTotalTokens, locale),
                            })}
                      </Body>
                    ) : null}
                  </View>
                ) : blockedVyKey ? (
                  <Body tone="muted">{t(blockedVyKey)}</Body>
                ) : (
                  <Body tone="muted">{t('meetings.detail.chatRecap.aiOffNote')}</Body>
                )}

                {vyAnswer?.state === 'fallback' ? (
                  <Banner tone="info" accessibilityLiveRegion="polite">
                    <Body tone="muted">{t('meetings.detail.chatRecap.fallbackNote')}</Body>
                    {vyAnswer.errorCode ? (
                      <Body tone="muted">{t(chatRecapRunErrorCodeKey(vyAnswer.errorCode))}</Body>
                    ) : null}
                  </Banner>
                ) : vyAnswer?.state === 'none' ? (
                  <Banner tone="info" accessibilityLiveRegion="polite">
                    <Body tone="muted">{t('meetings.detail.chatRecap.vyEmptyNote')}</Body>
                  </Banner>
                ) : null}

                {vyError ? (
                  <Banner tone="danger" accessibilityRole="alert" accessibilityLiveRegion="assertive">
                    <Body tone="danger">{vyError}</Body>
                  </Banner>
                ) : null}
              </View>
            </>
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}
