// SPDX-License-Identifier: AGPL-3.0-only
// Post-meeting Follow-up Email Composer modal (issue #9741, Refs #4889, Slice 3t):
// Recorder-only composer that lazily loads `meetings.followup.draft` ONLY when opened, works 100%
// with AI off (structured minutes + personal note styles, published translation/bilingual toggle,
// recipient picker capped at FOLLOWUP_RECIPIENTS_MAX = 20, 1-tap plain-text copy/share fallback),
// enforces explicit human safety gates (`confirmUnpublished`, per-outsider `confirmedOutsiders`,
// `confirmRepeat`, `reviewed` taint confirmation, `factsKey` stale reload, stable `idempotencyKey`),
// and offers optional opt-in Vy wording/note actions with cost estimates and mandatory human review.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Modal, ScrollView, Text, TextInput, View } from 'react-native';
import { deviceCrypto } from '../../platform/crypto.ts';
import type { SharePort } from '../../platform/share.ts';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  CheckboxRow,
  ChoiceChip,
  LinkButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { createIdempotencyKey, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  generateMeetingFollowupNote,
  loadMeetingFollowupDraft,
  loadMeetingFollowupNoteStatus,
  requestMeetingFollowupWording,
  sendMeetingFollowup,
  type LoadedFollowupNoteStatus,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  hasVisibleHermesText,
  isUnicodeControlOrFormat,
  sanitizeHermesDisplayLine,
} from './hermes-unicode.ts';
import {
  addFollowupExtraRecipient,
  bilingualAfterFollowupLoadError,
  buildFollowupSendPayload,
  buildOfflineFollowupFallbackText,
  buildPersonalNoteStarter,
  classifyFollowupRecipients,
  FOLLOWUP_CLOSING_MAX,
  FOLLOWUP_GREETING_MAX,
  FOLLOWUP_HINT_MAX,
  FOLLOWUP_LEAD_MAX,
  FOLLOWUP_NOTE_MAX,
  FOLLOWUP_RECIPIENTS_MAX,
  FOLLOWUP_SUBJECT_MAX,
  followupNoteStateKey,
  followupWordingStateKey,
  formatAskEstimateCost,
  formatFollowupPlainTextEmail,
  safeMeetingErrorKey,
  stageAfterFollowupLoadError,
  versionAfterFollowupLoadError,
  type MeetingFollowupDraft,
  type MeetingFollowupLanguage,
  type MeetingFollowupNoteAnswer,
  type MeetingFollowupSent,
  type MeetingFollowupStage,
  type MeetingFollowupStyle,
  type MeetingFollowupWording,
  type MeetingResults,
  type OrgMemberSummary,
} from './model.ts';

interface FollowupEmailModalProps {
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
  isRecorder: boolean;
  locale: Locale;
  aiEnabled: boolean;
  isReadOnly: boolean;
  accessRevoked: boolean;
  sharePort: SharePort;
  onClose: () => void;
  onSent: (sent: MeetingFollowupSent) => void;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  code?: string | null;
  retryAfterSeconds?: number | null;
  epoch?: number;
  scope?: string;
};

function isStaleSessionError(err: QueryReasonError | null | undefined): boolean {
  return Boolean(err && err.message === 'stale-session' && !err.reason);
}

function safeNormalizeNfc(raw: string): string {
  if (typeof raw.normalize !== 'function') return raw;
  try {
    return raw.normalize('NFC');
  } catch {
    return raw;
  }
}

/**
 * Hermes-safe multi-line text sanitizer: strips lone UTF-16 surrogates, C0/C1 controls,
 * BiDi overrides, invisible fillers, Unicode tags, and variation selectors while preserving
 * intentional line breaks. Returns empty string for invisible-only or whitespace-only input.
 */
export function sanitizeHermesMultilineText(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  let out = '';
  let chunkStart = 0;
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
    if (
      code === 0x0a ||
      code === 0x0d ||
      code === 0x85 ||
      code === 0x2028 ||
      code === 0x2029
    ) {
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
    if (code === 0x09 || code === 0x0b || code === 0x0c) {
      if (i > chunkStart) out += raw.slice(chunkStart, i);
      out += ' ';
      chunkStart = i + 1;
      continue;
    }
    if (isUnicodeControlOrFormat(code)) {
      if (i > chunkStart) out += raw.slice(chunkStart, i);
      chunkStart = i + 1;
    }
  }
  const cleaned =
    chunkStart === 0 ? raw : chunkStart < raw.length ? out + raw.slice(chunkStart) : out;
  const normalized = safeNormalizeNfc(cleaned);
  const lines = normalized
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]+/g, ' ').trim());
  let start = 0;
  while (start < lines.length && lines[start] === '') start += 1;
  let end = lines.length - 1;
  while (end >= start && lines[end] === '') end -= 1;
  if (start > end) return '';
  const compact: string[] = [];
  let prevBlank = false;
  for (let i = start; i <= end; i += 1) {
    const line = lines[i] ?? '';
    if (line.length === 0) {
      if (!prevBlank) {
        compact.push('');
        prevBlank = true;
      }
    } else {
      compact.push(line);
      prevBlank = false;
    }
  }
  const joined = compact.join('\n');
  return hasVisibleHermesText(joined) ? joined : '';
}

/**
 * Hermes-safe Vy hint cleaner: returns `undefined` when empty or invisible-only so
 * hidden/BiDi/control-only hints are never sent to Vy endpoints.
 */
export function sanitizeFollowupVyHint(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !hasVisibleHermesText(raw)) {
    return undefined;
  }
  const cleaned = sanitizeHermesDisplayLine(raw);
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Hermes-safe share sheet title resolver: prefers sanitized `subject`, falls back to
 * sanitized `meetingTitle`, and returns `undefined` when both are empty or invisible-only.
 */
export function sanitizeFollowupShareTitle(
  subject: unknown,
  meetingTitle: unknown,
): string | undefined {
  const safeSubject = sanitizeHermesDisplayLine(subject);
  if (safeSubject.length > 0) return safeSubject;
  const safeMeetingTitle = sanitizeHermesDisplayLine(meetingTitle);
  return safeMeetingTitle.length > 0 ? safeMeetingTitle : undefined;
}

/**
 * Hermes-safe recipient display label formatter: strips controls, BiDi overrides, invisible
 * fillers, and lone surrogates from both name and email.
 */
export function formatFollowupRecipientLabel(name: unknown, email: unknown): string {
  const safeName = sanitizeHermesDisplayLine(name);
  const safeEmail = sanitizeHermesDisplayLine(email);
  if (safeName.length > 0 && safeEmail.length > 0) {
    return `${safeName} (${safeEmail})`;
  }
  return safeName || safeEmail;
}

export function buildFollowupDraftQueryPrefix(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  meetingId: string,
): readonly ['meetings', 'followup-draft', string, string, string, string] {
  return ['meetings', 'followup-draft', serverUrl, orgSlug, userId ?? '', meetingId] as const;
}

export function buildFollowupNoteStatusQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  meetingId: string,
): readonly ['meetings', 'followup-note-status', string, string, string, string] {
  return ['meetings', 'followup-note-status', serverUrl, orgSlug, userId ?? '', meetingId] as const;
}

/**
 * Strict fail-closed readable tenant/user binding check (#11480): fails closed whenever
 * `serverUrl`, `orgSlug`, `userId`, or `bound` is null/empty/whitespace-only or mismatched.
 */
export function matchesReadableTenant(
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

// Authenticated online queries/mutations deliberately fail closed when userId or boundUserId is null.
export function matchesOnlineTenant(
  cur: ReturnType<typeof session.state>,
  bound: string | null | undefined,
  serverUrl: string,
  orgSlug: string,
  userId: string | null | undefined,
): boolean {
  return (
    cur.status === 'active' &&
    !cur.readOnly &&
    matchesReadableTenant(cur, bound, serverUrl, orgSlug, userId)
  );
}

/**
 * Formats finite non-negative numbers for locale display; non-finite or negative values
 * clamp safely to `"0"` so `"NaN"`, `"Infinity"`, or negative counts never render.
 */
export function formatNumberForLocale(value: number, locale: Locale): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return '0';
  }
  const safeValue = Object.is(value, -0) ? 0 : value;
  try {
    return new Intl.NumberFormat(locale === 'vi' ? 'vi-VN' : 'en-US').format(safeValue);
  } catch {
    return String(safeValue);
  }
}

/**
 * Validates `estimate.inputTokens` and `estimate.outputTokens` as finite non-negative numbers
 * and returns their floored finite sum, or `null` when either input is invalid or negative.
 */
export function safeFollowupEstimateTokens(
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
  const floored = Math.floor(total);
  return Object.is(floored, -0) ? 0 : floored;
}

/**
 * Normalizes `draft.sendsLeft` to a finite non-negative integer (treating `NaN`, `Infinity`,
 * and `<= 0` as `0` so the limit-reached banner and send validation trigger fail-closed).
 */
export function normalizeFollowupSendsLeft(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return 0;
  }
  const floored = Math.floor(raw);
  return Number.isFinite(floored) && floored > 0 ? floored : 0;
}

/**
 * Validates `retryAfterSeconds` as a finite positive number and returns `String(Math.ceil(n))`,
 * or `null` when invalid/non-positive so callers fall back to generic rate-limit copy.
 */
export function formatFollowupRetrySeconds(retryAfterSeconds: unknown): string | null {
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

export function formatFollowupActionError(outcome: {
  reason: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
}): string {
  if (outcome.reason === 'rate-limited') {
    const seconds = formatFollowupRetrySeconds(outcome.retryAfterSeconds);
    if (seconds !== null) {
      return t('meetings.detail.error.rateLimitedWait', { seconds });
    }
  }
  return t(safeMeetingErrorKey(outcome.reason));
}

function versionLanguageLabel(lang: MeetingFollowupLanguage): string {
  return lang === 'vi'
    ? t('meetings.detail.followup.versionVi')
    : t('meetings.detail.followup.versionEn');
}

export function FollowupEmailModal(props: FollowupEmailModalProps) {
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
    isRecorder,
    locale,
    aiEnabled,
    isReadOnly,
    accessRevoked,
    sharePort,
    onClose,
    onSent,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const currentScope = `${serverUrl}\u001f${orgSlug}\u001f${userId ?? ''}\u001f${meetingId}`;

  const [stageChoice, setStageChoice] = useState<MeetingFollowupStage | undefined>(undefined);
  const [versionChoice, setVersionChoice] = useState<MeetingFollowupLanguage | undefined>(undefined);
  const [bilingualChoice, setBilingualChoice] = useState(false);
  const [versionNotice, setVersionNotice] = useState<string | null>(null);
  const [style, setStyle] = useState<MeetingFollowupStyle>('structured');

  const [subject, setSubject] = useState('');
  const [greeting, setGreeting] = useState('');
  const [lead, setLead] = useState('');
  const [closing, setClosing] = useState('');
  const [fromVy, setFromVy] = useState(false);
  const [reviewed, setReviewed] = useState(false);
  const [hint, setHint] = useState('');
  const [beforeWording, setBeforeWording] = useState<{ lead: string; closing: string } | null>(null);
  const [wordingAnswer, setWordingAnswer] = useState<MeetingFollowupWording | null>(null);
  const [wordingPending, setWordingPending] = useState(false);
  const [wordingError, setWordingError] = useState<string | null>(null);

  const [noteBody, setNoteBody] = useState('');
  const [noteHint, setNoteHint] = useState('');
  const [noteFromVy, setNoteFromVy] = useState(false);
  const [noteReviewed, setNoteReviewed] = useState(false);
  const [beforeNote, setBeforeNote] = useState<string | null>(null);
  const [noteAnswer, setNoteAnswer] = useState<MeetingFollowupNoteAnswer | null>(null);
  const [notePending, setNotePending] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);

  const [confirmUnpublished, setConfirmUnpublished] = useState(false);
  const [chosenEmails, setChosenEmails] = useState<string[]>([]);
  const [extraEmails, setExtraEmails] = useState<string[]>([]);
  const [extraText, setExtraText] = useState('');
  const [extraErrorText, setExtraErrorText] = useState<string | null>(null);
  const [confirmedOutsiders, setConfirmedOutsiders] = useState<string[]>([]);
  const [confirmRepeat, setConfirmRepeat] = useState(false);
  const [serverRequiredRepeat, setServerRequiredRepeat] = useState(false);

  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [staleRequired, setStaleRequired] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [reloading, setReloading] = useState(false);
  const [copiedFallback, setCopiedFallback] = useState(false);
  const [fallbackBusy, setFallbackBusy] = useState(false);
  const [sessionInvalidated, setSessionInvalidated] = useState(false);
  const [fallbackFeedback, setFallbackFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);

  const hydratedDraftSigRef = useRef<string | null>(null);
  const idempotencyKeyRef = useRef<string>(createIdempotencyKey(deviceCrypto));
  const mountedRef = useRef(true);
  const qcRef = useRef(qc);
  const actingRef = useRef(false);
  const activeActionRef = useRef<'send' | 'wording' | 'note' | null>(null);
  const reloadingRef = useRef(false);
  const fallbackBusyRef = useRef(false);
  const requestSeqRef = useRef(0);
  const reloadLockSeqRef = useRef(0);
  const fallbackLockSeqRef = useRef(0);
  const scopeRef = useRef(currentScope);
  const latestScopeParamsRef = useRef({ serverUrl, orgSlug, userId, meetingId });
  const prevScopeRef = useRef({
    scope: currentScope,
    serverUrl,
    orgSlug,
    userId,
    meetingId,
  });
  const visibleRef = useRef(visible);
  const accessRevokedRef = useRef(accessRevoked);
  const isReadOnlyRef = useRef(isReadOnly);
  const aiEnabledRef = useRef(aiEnabled);
  const onCloseRef = useRef(onClose);
  const onSentRef = useRef(onSent);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);

  function purgeQueryTarget(
    target: { queryKey: readonly unknown[]; exact?: boolean },
    targetQc: ReturnType<typeof useQueryClient> = qcRef.current,
  ) {
    if (typeof targetQc.cancelQueries === 'function') {
      try {
        void Promise.resolve(targetQc.cancelQueries(target)).catch(() => undefined);
      } catch {
        // Never block teardown or revocation on query cancel failures.
      }
    }
    if (typeof targetQc.removeQueries === 'function') {
      try {
        targetQc.removeQueries(target);
      } catch {
        // Never block teardown or revocation on query cache purge failures.
      }
    }
  }

  function purgeFollowupQueries(
    targetServerUrl: string,
    targetOrgSlug: string,
    targetUserId: string | null,
    targetMeetingId: string,
    targetQc: ReturnType<typeof useQueryClient> = qcRef.current,
  ) {
    purgeQueryTarget(
      {
        queryKey: buildFollowupDraftQueryPrefix(
          targetServerUrl,
          targetOrgSlug,
          targetUserId,
          targetMeetingId,
        ),
      },
      targetQc,
    );
    purgeQueryTarget(
      {
        queryKey: buildFollowupNoteStatusQueryKey(
          targetServerUrl,
          targetOrgSlug,
          targetUserId,
          targetMeetingId,
        ),
        exact: true,
      },
      targetQc,
    );
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actingRef.current = false;
      activeActionRef.current = null;
      reloadingRef.current = false;
      fallbackBusyRef.current = false;
      requestSeqRef.current += 1;
      reloadLockSeqRef.current += 1;
      fallbackLockSeqRef.current += 1;
      const latest = latestScopeParamsRef.current;
      purgeFollowupQueries(
        latest.serverUrl,
        latest.orgSlug,
        latest.userId,
        latest.meetingId,
        qcRef.current,
      );
    };
  }, []);

  useEffect(() => {
    qcRef.current = qc;
  }, [qc]);

  useEffect(() => {
    scopeRef.current = currentScope;
    latestScopeParamsRef.current = { serverUrl, orgSlug, userId, meetingId };
  }, [currentScope, serverUrl, orgSlug, userId, meetingId]);

  useEffect(() => {
    const prev = prevScopeRef.current;
    if (prev.scope !== currentScope) {
      purgeFollowupQueries(prev.serverUrl, prev.orgSlug, prev.userId, prev.meetingId);
      prevScopeRef.current = {
        scope: currentScope,
        serverUrl,
        orgSlug,
        userId,
        meetingId,
      };
    }
  }, [currentScope, serverUrl, orgSlug, userId, meetingId]);

  useEffect(() => {
    visibleRef.current = visible;
    accessRevokedRef.current = accessRevoked;
    isReadOnlyRef.current = isReadOnly;
    aiEnabledRef.current = aiEnabled;
  }, [visible, accessRevoked, isReadOnly, aiEnabled]);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    onSentRef.current = onSent;
  }, [onSent]);

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
  }, [onScopeRevoked]);

  useEffect(() => {
    onMeetingNotFoundRef.current = onMeetingNotFound;
  }, [onMeetingNotFound]);

  function touchIdempotencyKey() {
    idempotencyKeyRef.current = createIdempotencyKey(deviceCrypto);
  }

  function resetComposerState() {
    actingRef.current = false;
    activeActionRef.current = null;
    reloadingRef.current = false;
    fallbackBusyRef.current = false;
    requestSeqRef.current += 1;
    reloadLockSeqRef.current += 1;
    fallbackLockSeqRef.current += 1;
    hydratedDraftSigRef.current = null;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    idempotencyKeyRef.current = createIdempotencyKey(deviceCrypto);
    if (!mountedRef.current) return;
    setStageChoice(undefined);
    setVersionChoice(undefined);
    setBilingualChoice(false);
    setVersionNotice(null);
    setStyle('structured');
    setSubject('');
    setGreeting('');
    setLead('');
    setClosing('');
    setFromVy(false);
    setReviewed(false);
    setHint('');
    setBeforeWording(null);
    setWordingAnswer(null);
    setWordingPending(false);
    setWordingError(null);
    setNoteBody('');
    setNoteHint('');
    setNoteFromVy(false);
    setNoteReviewed(false);
    setBeforeNote(null);
    setNoteAnswer(null);
    setNotePending(false);
    setNoteError(null);
    setConfirmUnpublished(false);
    setChosenEmails([]);
    setExtraEmails([]);
    setExtraText('');
    setExtraErrorText(null);
    setConfirmedOutsiders([]);
    setConfirmRepeat(false);
    setServerRequiredRepeat(false);
    setSending(false);
    setSendError(null);
    setStaleRequired(false);
    setReloadToken(0);
    setReloading(false);
    setCopiedFallback(false);
    setFallbackBusy(false);
    setFallbackFeedback(null);
  }

  const noteStatusQueryKey = useMemo(
    () => buildFollowupNoteStatusQueryKey(serverUrl, orgSlug, userId, meetingId),
    [serverUrl, orgSlug, userId, meetingId],
  );

  // Full clean reset on modal open/close or server/org/user/meeting switch.
  useEffect(() => {
    setSessionInvalidated(false);
    resetComposerState();
  }, [visible, currentScope]);

  // Wipe sensitive composer state immediately if access is revoked while open.
  useEffect(() => {
    if (!accessRevoked) return;
    resetComposerState();
    purgeFollowupQueries(serverUrl, orgSlug, userId, meetingId);
  }, [accessRevoked, serverUrl, orgSlug, userId, meetingId]);

  // Cancel in-flight online operations if device enters offline read-only mode.
  useEffect(() => {
    if (!isReadOnly) return;
    actingRef.current = false;
    activeActionRef.current = null;
    reloadingRef.current = false;
    requestSeqRef.current += 1;
    reloadLockSeqRef.current += 1;
    if (mountedRef.current) {
      setSending(false);
      setWordingPending(false);
      setNotePending(false);
      setReloading(false);
    }
  }, [isReadOnly]);

  // Cancel in-flight Vy calls if AI is disabled while modal is open (without disrupting manual send).
  useEffect(() => {
    if (aiEnabled) return;
    if (activeActionRef.current === 'wording' || activeActionRef.current === 'note') {
      actingRef.current = false;
      activeActionRef.current = null;
      requestSeqRef.current += 1;
    }
    if (mountedRef.current) {
      setWordingPending(false);
      setNotePending(false);
      setWordingError(null);
      setNoteError(null);
    }
  }, [aiEnabled]);

  // Wipe sensitive drafts and close modal immediately if tenant/account/epoch changes; cancel in-flight ops if device flips offline.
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
        resetComposerState();
        purgeFollowupQueries(serverUrl, orgSlug, userId, meetingId);
        if (mountedRef.current) {
          setSessionInvalidated(true);
          if (visibleRef.current) {
            onCloseRef.current();
          }
        }
        return;
      }
      if (cur.status === 'active' && cur.readOnly) {
        actingRef.current = false;
        activeActionRef.current = null;
        reloadingRef.current = false;
        requestSeqRef.current += 1;
        reloadLockSeqRef.current += 1;
        if (mountedRef.current) {
          setSending(false);
          setWordingPending(false);
          setNotePending(false);
          setReloading(false);
        }
      }
    });
  }, [serverUrl, orgSlug, userId, meetingId]);

  function isSameReadableTenantEpoch(startEpoch: number): boolean {
    return (
      meetingsCache.epoch() === startEpoch &&
      matchesReadableTenant(session.state(), session.boundUserId(), serverUrl, orgSlug, userId)
    );
  }

  function isSameOnlineTenantEpoch(startEpoch: number): boolean {
    return (
      meetingsCache.epoch() === startEpoch &&
      matchesOnlineTenant(session.state(), session.boundUserId(), serverUrl, orgSlug, userId)
    );
  }

  const sessionReadable =
    !sessionInvalidated &&
    matchesReadableTenant(session.state(), session.boundUserId(), serverUrl, orgSlug, userId);
  const sessionOnline =
    !sessionInvalidated &&
    matchesOnlineTenant(session.state(), session.boundUserId(), serverUrl, orgSlug, userId);
  const canQueryOnline =
    visible && !isReadOnly && !accessRevoked && isRecorder && role !== 'viewer' && sessionOnline;
  const effectiveBilingualChoice = stageChoice === 'draft' ? false : bilingualChoice;
  const effectiveVersionChoice =
    stageChoice === 'draft' || effectiveBilingualChoice ? undefined : versionChoice;

  const draftQueryKey = useMemo(
    () =>
      [
        ...buildFollowupDraftQueryPrefix(serverUrl, orgSlug, userId, meetingId),
        stageChoice ?? 'default',
        effectiveVersionChoice ?? 'orig',
        effectiveBilingualChoice ? 'bi' : 'mono',
      ] as const,
    [
      serverUrl,
      orgSlug,
      userId,
      meetingId,
      stageChoice,
      effectiveVersionChoice,
      effectiveBilingualChoice,
    ],
  );

  // Lazily loads `meetings.followup.draft` ONLY when the modal opens.
  const draftQuery = useQuery<MeetingFollowupDraft, QueryReasonError>({
    queryKey: draftQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const startScope = currentScope;
      if (
        signal.aborted ||
        !mountedRef.current ||
        !visibleRef.current ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      const outcome = await loadMeetingFollowupDraft(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              !signal.aborted &&
              mountedRef.current &&
              visibleRef.current &&
              scopeRef.current === startScope &&
              isSameOnlineTenantEpoch(startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          stage: stageChoice,
          versionLanguage: effectiveVersionChoice,
          bilingual: effectiveBilingualChoice,
          role,
          isRecorder,
          accessRevoked,
        },
      );
      if (
        signal.aborted ||
        !mountedRef.current ||
        !visibleRef.current ||
        scopeRef.current !== startScope ||
        accessRevokedRef.current ||
        isReadOnlyRef.current ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          code: outcome.code ?? null,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          epoch: startEpoch,
          scope: startScope,
        });
      }
      return outcome.value;
    },
    enabled: canQueryOnline,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });

  // Lazily loads `meetings.followup.noteStatus` ONLY when modal is visible AND AI is enabled.
  const noteStatusQuery = useQuery<LoadedFollowupNoteStatus, QueryReasonError>({
    queryKey: noteStatusQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const startScope = currentScope;
      if (
        signal.aborted ||
        !mountedRef.current ||
        !visibleRef.current ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      const outcome = await loadMeetingFollowupNoteStatus(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              !signal.aborted &&
              mountedRef.current &&
              visibleRef.current &&
              scopeRef.current === startScope &&
              isSameOnlineTenantEpoch(startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          role,
          isRecorder,
          aiEnabled,
          accessRevoked,
        },
      );
      if (
        signal.aborted ||
        !mountedRef.current ||
        !visibleRef.current ||
        scopeRef.current !== startScope ||
        accessRevokedRef.current ||
        isReadOnlyRef.current ||
        !aiEnabledRef.current ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          code: outcome.code ?? null,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          epoch: startEpoch,
          scope: startScope,
        });
      }
      return outcome.value;
    },
    enabled: canQueryOnline && aiEnabled,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });

  // Automatic stage / version / bilingual fallback on load error (mirrors web FollowupBody).
  const draftErrCode = draftQuery.error?.code ?? null;
  const fallbackStage = draftQuery.error
    ? stageAfterFollowupLoadError(stageChoice, draftErrCode)
    : stageChoice;
  const fallbackVersion = draftQuery.error
    ? versionAfterFollowupLoadError(effectiveVersionChoice, draftErrCode)
    : effectiveVersionChoice;
  const fallbackBilingual = draftQuery.error
    ? bilingualAfterFollowupLoadError(effectiveBilingualChoice, draftErrCode)
    : effectiveBilingualChoice;

  useEffect(() => {
    if (fallbackStage !== stageChoice) {
      setStageChoice(fallbackStage);
    }
  }, [fallbackStage, stageChoice]);

  useEffect(() => {
    if (fallbackVersion !== effectiveVersionChoice && stageChoice !== 'draft') {
      if (draftErrCode === 'MINUTES_VERSION_INCOMPLETE') {
        setVersionNotice(t('meetings.detail.followup.versionIncompleteNotice'));
      }
      setVersionChoice(fallbackVersion);
    }
  }, [fallbackVersion, effectiveVersionChoice, stageChoice, draftErrCode]);

  useEffect(() => {
    if (fallbackBilingual !== effectiveBilingualChoice && stageChoice !== 'draft') {
      if (draftErrCode === 'MINUTES_VERSION_INCOMPLETE') {
        setVersionNotice(t('meetings.detail.followup.versionIncompleteNotice'));
      }
      setBilingualChoice(fallbackBilingual);
    }
  }, [fallbackBilingual, effectiveBilingualChoice, stageChoice, draftErrCode]);

  useEffect(() => {
    const errors = [draftQuery.error, noteStatusQuery.error].filter(
      (err): err is QueryReasonError =>
        err !== null && err !== undefined && !isStaleSessionError(err),
    );
    if (errors.length === 0) {
      revokedErrRef.current = null;
      notFoundErrRef.current = null;
      return;
    }

    const revokedErr = errors.find(
      (err) => err.reason === 'module-disabled' || err.reason === 'auth',
    );
    const notFoundErr = errors.find((err) => err.reason === 'not-found');
    if (!revokedErr) {
      revokedErrRef.current = null;
    }
    if (!notFoundErr) {
      notFoundErrRef.current = null;
    }

    if (
      !mountedRef.current ||
      !visible ||
      !visibleRef.current ||
      accessRevoked ||
      accessRevokedRef.current ||
      isReadOnly ||
      isReadOnlyRef.current
    ) {
      return;
    }

    if (revokedErr) {
      if (revokedErrRef.current !== revokedErr) {
        if (revokedErr.scope && revokedErr.scope !== scopeRef.current) {
          return;
        }
        const errEpoch =
          typeof revokedErr.epoch === 'number' ? revokedErr.epoch : meetingsCache.epoch();
        if (!isSameOnlineTenantEpoch(errEpoch)) {
          return;
        }
        resetComposerState();
        purgeFollowupQueries(serverUrl, orgSlug, userId, meetingId);
        revokedErrRef.current = revokedErr;
        onCloseRef.current();
        onScopeRevokedRef.current();
      }
      return;
    }

    if (notFoundErr) {
      if (notFoundErrRef.current !== notFoundErr) {
        if (notFoundErr.scope && notFoundErr.scope !== scopeRef.current) {
          return;
        }
        const errEpoch =
          typeof notFoundErr.epoch === 'number' ? notFoundErr.epoch : meetingsCache.epoch();
        if (!isSameOnlineTenantEpoch(errEpoch)) {
          return;
        }
        resetComposerState();
        purgeFollowupQueries(serverUrl, orgSlug, userId, meetingId);
        notFoundErrRef.current = notFoundErr;
        onCloseRef.current();
        onMeetingNotFoundRef.current();
      }
    }
  }, [
    draftQuery.error,
    noteStatusQuery.error,
    visible,
    accessRevoked,
    isReadOnly,
    serverUrl,
    orgSlug,
    userId,
    meetingId,
  ]);

  const draft = sessionOnline && !isReadOnly && !accessRevoked ? (draftQuery.data ?? null) : null;
  const draftSignature = draft
    ? `${draft.meetingId}:${draft.stage ?? 'published'}:${draft.lang}:${draft.bilingual ? 'bi' : 'mono'}:${draft.factsKey}`
    : null;

  // Hydrate composer fields whenever a fresh draft version loads for the bound online tenant.
  useEffect(() => {
    if (
      !visible ||
      !draft ||
      !draftSignature ||
      sessionInvalidated ||
      isReadOnly ||
      accessRevoked ||
      !matchesOnlineTenant(session.state(), session.boundUserId(), serverUrl, orgSlug, userId)
    ) {
      return;
    }
    if (hydratedDraftSigRef.current === draftSignature) return;
    hydratedDraftSigRef.current = draftSignature;
    touchIdempotencyKey();
    const isBi = (draft.stage ?? 'published') === 'published' && draft.bilingual === true;
    if (isBi) setStyle('structured');
    setSubject(draft.words.subject);
    setGreeting(draft.words.greeting);
    setLead(draft.words.lead);
    setClosing(draft.words.closing);
    setFromVy(false);
    setReviewed(false);
    setBeforeWording(null);
    setWordingAnswer(null);
    setWordingError(null);
    setNoteBody(buildPersonalNoteStarter(draft));
    setNoteFromVy(false);
    setNoteReviewed(false);
    setBeforeNote(null);
    setNoteAnswer(null);
    setNoteError(null);
    setConfirmUnpublished(false);
    setChosenEmails(draft.recipients.filter((r) => !r.alreadySent).map((r) => r.email));
    setExtraEmails([]);
    setExtraText('');
    setExtraErrorText(null);
    setConfirmedOutsiders([]);
    setConfirmRepeat(false);
    setServerRequiredRepeat(false);
    setSendError(null);
    setStaleRequired(false);
    setCopiedFallback(false);
    setFallbackFeedback(null);
  }, [
    visible,
    draft,
    draftSignature,
    reloadToken,
    sessionInvalidated,
    isReadOnly,
    accessRevoked,
    serverUrl,
    orgSlug,
    userId,
  ]);

  const recorderEmail = useMemo(() => {
    if (!userId) return null;
    const match = orgMembers.find((m) => m.userId.toLowerCase() === userId.toLowerCase());
    return match?.email ?? null;
  }, [orgMembers, userId]);
  const normalizedRecorderEmail = useMemo(
    () => (recorderEmail ? recorderEmail.trim().toLowerCase() : null),
    [recorderEmail],
  );

  const effectiveStage: MeetingFollowupStage = draft?.stage ?? 'published';
  const availableVersions = useMemo(
    () => (draft?.availableVersions ?? []).filter((v): v is MeetingFollowupLanguage => v === 'vi' || v === 'en'),
    [draft?.availableVersions],
  );
  const effectiveBilingual =
    effectiveStage === 'published' &&
    availableVersions.length > 0 &&
    (effectiveBilingualChoice || draft?.bilingual === true);
  const activeVersionLanguage: MeetingFollowupLanguage | undefined =
    !effectiveBilingual &&
    effectiveStage === 'published' &&
    effectiveVersionChoice &&
    availableVersions.includes(effectiveVersionChoice)
      ? effectiveVersionChoice
      : undefined;

  const recipientClassification = useMemo(
    () =>
      classifyFollowupRecipients({
        suggested: draft?.recipients ?? [],
        chosenEmails,
        confirmedOutsiderEmails: confirmedOutsiders,
        recorderEmail,
      }),
    [draft?.recipients, chosenEmails, confirmedOutsiders, recorderEmail],
  );

  const askRepeat = recipientClassification.repeats.length > 0 || serverRequiredRepeat;
  const safeSendsLeft = draft ? normalizeFollowupSendsLeft(draft.sendsLeft) : 0;

  const sendValidation = useMemo(() => {
    if (!draft) return null;
    return buildFollowupSendPayload({
      meetingId: draft.meetingId,
      style,
      stage: effectiveStage,
      versionLanguage: activeVersionLanguage,
      bilingual: effectiveBilingual,
      factsKey: draft.factsKey,
      subject,
      greeting,
      lead,
      closing,
      body: noteBody,
      fromVy: style === 'personal_note' ? noteFromVy : fromVy,
      reviewed: style === 'personal_note' ? noteReviewed : reviewed,
      confirmUnpublished: effectiveStage === 'draft' ? confirmUnpublished : false,
      suggestedRecipients: draft.recipients,
      recipients: chosenEmails,
      confirmedOutsiders,
      confirmRepeat,
      requireRepeatConfirm: serverRequiredRepeat,
      recorderEmail,
      sendsLeft: safeSendsLeft,
      idempotencyKey: idempotencyKeyRef.current,
    });
  }, [
    draft,
    style,
    effectiveStage,
    activeVersionLanguage,
    effectiveBilingual,
    subject,
    greeting,
    lead,
    closing,
    noteBody,
    noteFromVy,
    noteReviewed,
    fromVy,
    reviewed,
    confirmUnpublished,
    chosenEmails,
    confirmedOutsiders,
    confirmRepeat,
    serverRequiredRepeat,
    recorderEmail,
    safeSendsLeft,
  ]);

  const offlineFallbackText = useMemo(
    () =>
      sessionReadable && isReadOnly && !accessRevoked
        ? buildOfflineFollowupFallbackText({
            title: meetingTitle,
            heldAtLabel,
            results,
            orgMembers,
            locale,
          })
        : null,
    [sessionReadable, isReadOnly, accessRevoked, meetingTitle, heldAtLabel, results, orgMembers, locale],
  );

  const plainTextFallback = useMemo(() => {
    if (!sessionReadable || accessRevoked) {
      return '';
    }
    if (draft) {
      return formatFollowupPlainTextEmail({
        style,
        lang: draft.lang,
        subject,
        greeting,
        lead,
        closing,
        noteBody,
        facts: draft.facts,
        secondary: draft.secondary ?? null,
      });
    }
    return offlineFallbackText ?? '';
  }, [sessionReadable, accessRevoked, draft, style, subject, greeting, lead, closing, noteBody, offlineFallbackText]);

  const busy = sending || wordingPending || notePending;
  const noteStatus = aiEnabled ? noteStatusQuery.data?.status ?? null : null;
  const noteEstimate = aiEnabled ? noteStatusQuery.data?.estimate ?? null : null;
  const noteEstimateTokens = safeFollowupEstimateTokens(noteEstimate);
  const noteFormattedCost = noteEstimate ? formatAskEstimateCost(noteEstimate.cost, locale) : null;
  const noteAiOff = noteStatus !== null && !noteStatus.enabled && noteStatus.reason === 'off';
  const noteDisabledReason =
    noteStatus &&
    !noteStatus.enabled &&
    (noteStatus.reason === 'forbidden' ||
      noteStatus.reason === 'paused' ||
      noteStatus.reason === 'budget')
      ? noteStatus.reason
      : null;
  const noteActionBlocked = noteStatus !== null && !noteStatus.enabled;

  function handleRequestClose() {
    if (busy) return;
    resetComposerState();
    onClose();
  }

  function handleToggleRecipient(email: string) {
    if (busy) return;
    setSendError(null);
    setExtraErrorText(null);
    const alreadySelected = chosenEmails.includes(email);
    if (!alreadySelected && chosenEmails.length >= FOLLOWUP_RECIPIENTS_MAX) {
      setExtraErrorText(
        t('meetings.detail.followup.recipientLimitReached', {
          max: String(FOLLOWUP_RECIPIENTS_MAX),
        }),
      );
      return;
    }
    touchIdempotencyKey();
    setServerRequiredRepeat(false);
    setChosenEmails((prev) =>
      alreadySelected ? prev.filter((item) => item !== email) : [...prev, email],
    );
  }

  function handleToggleOutsiderConfirm(email: string) {
    if (busy) return;
    touchIdempotencyKey();
    setSendError(null);
    setConfirmedOutsiders((prev) =>
      prev.includes(email) ? prev.filter((item) => item !== email) : [...prev, email],
    );
  }

  function handleAddExtraEmail() {
    if (busy || !draft) return;
    const outcome = addFollowupExtraRecipient({
      rawEmail: extraText,
      suggested: draft.recipients,
      extra: extraEmails,
      chosen: chosenEmails,
    });
    if (!outcome.ok) {
      setExtraErrorText(
        outcome.reason === 'limit-reached'
          ? t('meetings.detail.followup.recipientLimitReached', {
              max: String(FOLLOWUP_RECIPIENTS_MAX),
            })
          : t('meetings.detail.followup.addressInvalid'),
      );
      return;
    }
    setExtraErrorText(null);
    setExtraText('');
    setSendError(null);
    setServerRequiredRepeat(false);
    setExtraEmails(outcome.extra);
    setChosenEmails(outcome.chosen);
    touchIdempotencyKey();
  }

  async function handleAskVyWording() {
    if (
      !visible ||
      !visibleRef.current ||
      !draft ||
      !aiEnabled ||
      !aiEnabledRef.current ||
      isReadOnly ||
      isReadOnlyRef.current ||
      accessRevoked ||
      accessRevokedRef.current ||
      actingRef.current ||
      reloadingRef.current ||
      fallbackBusyRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(startEpoch)) {
      return;
    }
    const activeScope = currentScope;
    const seq = ++requestSeqRef.current;
    let shouldInvalidateNoteStatus = true;
    actingRef.current = true;
    activeActionRef.current = 'wording';
    setWordingPending(true);
    setWordingError(null);
    try {
      const outcome = await requestMeetingFollowupWording(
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
          meetingId: draft.meetingId,
          stage: effectiveStage,
          versionLanguage: activeVersionLanguage,
          hint: sanitizeFollowupVyHint(hint),
          role,
          isRecorder,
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
        isReadOnlyRef.current ||
        !aiEnabledRef.current ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          shouldInvalidateNoteStatus = false;
          purgeFollowupQueries(serverUrl, orgSlug, userId, meetingId);
          resetComposerState();
          onCloseRef.current();
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          shouldInvalidateNoteStatus = false;
          purgeFollowupQueries(serverUrl, orgSlug, userId, meetingId);
          resetComposerState();
          onCloseRef.current();
          onMeetingNotFoundRef.current();
          return;
        }
        setWordingError(formatFollowupActionError(outcome));
        return;
      }
      setWordingAnswer(outcome.value);
      if (outcome.value.ai === 'used' && outcome.value.words) {
        setBeforeWording((prev) => prev ?? { lead, closing });
        setLead(outcome.value.words.lead);
        setClosing(outcome.value.words.closing);
        setFromVy(true);
        setReviewed(false);
        touchIdempotencyKey();
      }
    } catch {
      if (
        mountedRef.current &&
        visibleRef.current &&
        scopeRef.current === activeScope &&
        requestSeqRef.current === seq &&
        !accessRevokedRef.current &&
        !isReadOnlyRef.current &&
        aiEnabledRef.current &&
        isSameOnlineTenantEpoch(startEpoch)
      ) {
        setWordingError(formatFollowupActionError({ reason: 'refused' }));
      }
    } finally {
      if (scopeRef.current === activeScope && requestSeqRef.current === seq) {
        actingRef.current = false;
        activeActionRef.current = null;
        if (mountedRef.current) {
          setWordingPending(false);
        }
      }
      if (
        shouldInvalidateNoteStatus &&
        mountedRef.current &&
        scopeRef.current === activeScope &&
        !accessRevokedRef.current &&
        !isReadOnlyRef.current &&
        isSameOnlineTenantEpoch(startEpoch)
      ) {
        void qcRef.current.invalidateQueries({ queryKey: noteStatusQueryKey, exact: true });
      }
    }
  }

  async function handleGenerateVyNote() {
    if (
      !visible ||
      !visibleRef.current ||
      !draft ||
      !aiEnabled ||
      !aiEnabledRef.current ||
      isReadOnly ||
      isReadOnlyRef.current ||
      accessRevoked ||
      accessRevokedRef.current ||
      actingRef.current ||
      reloadingRef.current ||
      fallbackBusyRef.current ||
      noteActionBlocked
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(startEpoch)) {
      return;
    }
    const activeScope = currentScope;
    const seq = ++requestSeqRef.current;
    let shouldInvalidateNoteStatus = true;
    actingRef.current = true;
    activeActionRef.current = 'note';
    setNotePending(true);
    setNoteError(null);
    try {
      const outcome = await generateMeetingFollowupNote(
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
          meetingId: draft.meetingId,
          stage: effectiveStage,
          versionLanguage: activeVersionLanguage,
          hint: sanitizeFollowupVyHint(noteHint),
          role,
          isRecorder,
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
        isReadOnlyRef.current ||
        !aiEnabledRef.current ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          shouldInvalidateNoteStatus = false;
          purgeFollowupQueries(serverUrl, orgSlug, userId, meetingId);
          resetComposerState();
          onCloseRef.current();
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          shouldInvalidateNoteStatus = false;
          purgeFollowupQueries(serverUrl, orgSlug, userId, meetingId);
          resetComposerState();
          onCloseRef.current();
          onMeetingNotFoundRef.current();
          return;
        }
        setNoteError(formatFollowupActionError(outcome));
        return;
      }
      setNoteAnswer(outcome.value);
      if (outcome.value.ai === 'used' && outcome.value.note !== null) {
        setBeforeNote((prev) => prev ?? noteBody);
        setNoteBody(outcome.value.note);
        setNoteFromVy(true);
        setNoteReviewed(false);
        touchIdempotencyKey();
      }
    } catch {
      if (
        mountedRef.current &&
        visibleRef.current &&
        scopeRef.current === activeScope &&
        requestSeqRef.current === seq &&
        !accessRevokedRef.current &&
        !isReadOnlyRef.current &&
        aiEnabledRef.current &&
        isSameOnlineTenantEpoch(startEpoch)
      ) {
        setNoteError(formatFollowupActionError({ reason: 'refused' }));
      }
    } finally {
      if (scopeRef.current === activeScope && requestSeqRef.current === seq) {
        actingRef.current = false;
        activeActionRef.current = null;
        if (mountedRef.current) {
          setNotePending(false);
        }
      }
      if (
        shouldInvalidateNoteStatus &&
        mountedRef.current &&
        scopeRef.current === activeScope &&
        !accessRevokedRef.current &&
        !isReadOnlyRef.current &&
        isSameOnlineTenantEpoch(startEpoch)
      ) {
        void qcRef.current.invalidateQueries({ queryKey: noteStatusQueryKey, exact: true });
      }
    }
  }

  async function handleReloadDraft() {
    if (
      !visible ||
      !visibleRef.current ||
      busy ||
      actingRef.current ||
      reloadingRef.current ||
      fallbackBusyRef.current ||
      draftQuery.isFetching ||
      isReadOnly ||
      isReadOnlyRef.current ||
      accessRevoked ||
      accessRevokedRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(startEpoch)) {
      return;
    }
    const activeScope = currentScope;
    const seq = ++requestSeqRef.current;
    const lockSeq = ++reloadLockSeqRef.current;
    reloadingRef.current = true;
    setReloading(true);
    setSendError(null);
    try {
      const refreshed = await draftQuery.refetch();
      if (
        !mountedRef.current ||
        !visibleRef.current ||
        scopeRef.current !== activeScope ||
        requestSeqRef.current !== seq ||
        accessRevokedRef.current ||
        isReadOnlyRef.current ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        return;
      }
      if (refreshed.isSuccess && refreshed.data) {
        hydratedDraftSigRef.current = null;
        setStaleRequired(false);
        setReloadToken((n) => n + 1);
      }
    } catch {
      // Query errors are surfaced through draftQuery.error.
    } finally {
      if (scopeRef.current === activeScope && reloadLockSeqRef.current === lockSeq) {
        reloadingRef.current = false;
        if (mountedRef.current) {
          setReloading(false);
        }
      }
    }
  }

  async function handleSendEmail() {
    if (
      !visible ||
      !visibleRef.current ||
      !draft ||
      isReadOnly ||
      isReadOnlyRef.current ||
      accessRevoked ||
      accessRevokedRef.current ||
      actingRef.current ||
      reloadingRef.current ||
      fallbackBusyRef.current ||
      draftQuery.isFetching ||
      staleRequired ||
      !sendValidation?.ok
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(startEpoch)) {
      return;
    }
    const activeScope = currentScope;
    const seq = ++requestSeqRef.current;
    const snapshotKey = idempotencyKeyRef.current;
    actingRef.current = true;
    activeActionRef.current = 'send';
    setSending(true);
    setSendError(null);
    setStaleRequired(false);

    try {
      const outcome = await sendMeetingFollowup(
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
          meetingId: draft.meetingId,
          style,
          stage: effectiveStage,
          versionLanguage: activeVersionLanguage,
          bilingual: effectiveBilingual,
          factsKey: draft.factsKey,
          subject,
          greeting,
          lead,
          closing,
          body: noteBody,
          fromVy: style === 'personal_note' ? noteFromVy : fromVy,
          reviewed: style === 'personal_note' ? noteReviewed : reviewed,
          confirmUnpublished: effectiveStage === 'draft' ? confirmUnpublished : false,
          suggestedRecipients: draft.recipients,
          recipients: chosenEmails,
          confirmedOutsiders,
          confirmRepeat,
          requireRepeatConfirm: serverRequiredRepeat,
          recorderEmail,
          sendsLeft: safeSendsLeft,
          idempotencyKey: snapshotKey,
          role,
          isRecorder,
          accessRevoked,
        },
      );
      if (
        !mountedRef.current ||
        !visibleRef.current ||
        scopeRef.current !== activeScope ||
        requestSeqRef.current !== seq ||
        accessRevokedRef.current ||
        isReadOnlyRef.current ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeFollowupQueries(serverUrl, orgSlug, userId, meetingId);
          resetComposerState();
          onCloseRef.current();
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          purgeFollowupQueries(serverUrl, orgSlug, userId, meetingId);
          resetComposerState();
          onCloseRef.current();
          onMeetingNotFoundRef.current();
          return;
        }
        // Keep the same idempotencyKey on transient offline drops so retry replays cleanly;
        // rotate on non-transient domain errors so subsequent fixed edits submit a new request.
        if (outcome.reason !== 'offline') {
          touchIdempotencyKey();
        }
        if (outcome.reason === 'followup-stale') {
          setStaleRequired(true);
        }
        if (outcome.reason === 'followup-already-sent') {
          setServerRequiredRepeat(true);
        }
        setSendError(formatFollowupActionError(outcome));
        return;
      }

      touchIdempotencyKey();
      void qcRef.current.invalidateQueries({
        queryKey: ['meetings', 'followup-replies', serverUrl, orgSlug, userId ?? '', meetingId],
        exact: true,
      });
      onSentRef.current(outcome.value);
      onCloseRef.current();
    } catch {
      if (
        mountedRef.current &&
        visibleRef.current &&
        scopeRef.current === activeScope &&
        requestSeqRef.current === seq &&
        !accessRevokedRef.current &&
        !isReadOnlyRef.current &&
        isSameOnlineTenantEpoch(startEpoch)
      ) {
        setSendError(formatFollowupActionError({ reason: 'refused' }));
      }
    } finally {
      if (scopeRef.current === activeScope && requestSeqRef.current === seq) {
        actingRef.current = false;
        activeActionRef.current = null;
        if (mountedRef.current) {
          setSending(false);
        }
      }
    }
  }

  async function handleCopyFallback() {
    const text = plainTextFallback.trim();
    if (
      !text ||
      !hasVisibleHermesText(text) ||
      !visible ||
      !visibleRef.current ||
      accessRevoked ||
      accessRevokedRef.current ||
      busy ||
      actingRef.current ||
      reloadingRef.current ||
      fallbackBusyRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    if (!isSameReadableTenantEpoch(startEpoch)) {
      return;
    }
    const activeScope = currentScope;
    const seq = ++requestSeqRef.current;
    const lockSeq = ++fallbackLockSeqRef.current;
    fallbackBusyRef.current = true;
    setFallbackBusy(true);

    const isStillValid = () =>
      mountedRef.current &&
      visibleRef.current &&
      !accessRevokedRef.current &&
      scopeRef.current === activeScope &&
      requestSeqRef.current === seq &&
      isSameReadableTenantEpoch(startEpoch);

    try {
      const ok = await sharePort.copyText(text);
      if (!isStillValid()) {
        return;
      }
      setCopiedFallback(ok);
      setFallbackFeedback(
        ok
          ? { tone: 'info', text: t('meetings.detail.followup.copiedSuccess') }
          : { tone: 'danger', text: t('meetings.detail.followup.copyError') },
      );
    } catch {
      if (isStillValid()) {
        setCopiedFallback(false);
        setFallbackFeedback({
          tone: 'danger',
          text: t('meetings.detail.followup.copyError'),
        });
      }
    } finally {
      if (scopeRef.current === activeScope && fallbackLockSeqRef.current === lockSeq) {
        fallbackBusyRef.current = false;
        if (mountedRef.current) {
          setFallbackBusy(false);
        }
      }
    }
  }

  async function handleShareFallback() {
    const text = plainTextFallback.trim();
    if (
      !text ||
      !hasVisibleHermesText(text) ||
      !visible ||
      !visibleRef.current ||
      accessRevoked ||
      accessRevokedRef.current ||
      busy ||
      actingRef.current ||
      reloadingRef.current ||
      fallbackBusyRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    if (!isSameReadableTenantEpoch(startEpoch)) {
      return;
    }
    const activeScope = currentScope;
    const seq = ++requestSeqRef.current;
    const lockSeq = ++fallbackLockSeqRef.current;
    fallbackBusyRef.current = true;
    setFallbackBusy(true);

    const isStillValid = () =>
      mountedRef.current &&
      visibleRef.current &&
      !accessRevokedRef.current &&
      scopeRef.current === activeScope &&
      requestSeqRef.current === seq &&
      isSameReadableTenantEpoch(startEpoch);

    try {
      const result = await sharePort.shareText({
        title: sanitizeFollowupShareTitle(subject, meetingTitle),
        message: text,
      });
      if (!isStillValid()) {
        return;
      }
      if (result === 'shared') {
        setFallbackFeedback({ tone: 'info', text: t('meetings.detail.followup.sharedSuccess') });
      } else if (result === 'dismissed') {
        setFallbackFeedback(null);
      } else {
        setFallbackFeedback({ tone: 'danger', text: t('meetings.detail.followup.shareUnavailable') });
      }
    } catch {
      if (isStillValid()) {
        setFallbackFeedback({ tone: 'danger', text: t('meetings.detail.followup.shareUnavailable') });
      }
    } finally {
      if (scopeRef.current === activeScope && fallbackLockSeqRef.current === lockSeq) {
        fallbackBusyRef.current = false;
        if (mountedRef.current) {
          setFallbackBusy(false);
        }
      }
    }
  }

  const sanitizedFactsPreview = useMemo(() => {
    if (!draft) return null;
    const ownerLabel = t('meetings.detail.followup.factsOwner');
    const dueLabel = t('meetings.detail.followup.factsDue');
    const sanitizeFactItems = (
      items: readonly { title: string; who?: string | null; when?: string | null }[],
    ): string[] =>
      items
        .map((item) => {
          const parts: string[] = [];
          const safeTitle = sanitizeHermesDisplayLine(item.title);
          const safeWho = sanitizeHermesDisplayLine(item.who);
          const safeWhen = sanitizeHermesDisplayLine(item.when);
          if (safeTitle.length > 0) parts.push(safeTitle);
          if (safeWho.length > 0) parts.push(`${ownerLabel}: ${safeWho}`);
          if (safeWhen.length > 0) parts.push(`${dueLabel}: ${safeWhen}`);
          return parts.join(', ');
        })
        .filter((line) => line.length > 0);

    const summary = sanitizeHermesMultilineText(draft.facts.summary);
    const decisions = draft.facts.decisions
      .map((decision) => sanitizeHermesDisplayLine(decision))
      .filter((decision) => decision.length > 0);
    const items = sanitizeFactItems(draft.facts.items);

    const secondary = draft.secondary
      ? {
          lang: draft.secondary.lang,
          summary: sanitizeHermesMultilineText(draft.secondary.facts.summary),
          decisions: draft.secondary.facts.decisions
            .map((decision) => sanitizeHermesDisplayLine(decision))
            .filter((decision) => decision.length > 0),
          items: sanitizeFactItems(draft.secondary.facts.items),
        }
      : null;

    return {
      summary,
      decisions,
      items,
      secondary:
        secondary &&
        (secondary.summary.length > 0 ||
          secondary.decisions.length > 0 ||
          secondary.items.length > 0)
          ? secondary
          : null,
    };
  }, [draft, locale]);

  function renderFactsPreview(noteKey: 'meetings.detail.followup.factsStructuredNote' | 'meetings.detail.followup.factsCompareNote') {
    if (!sanitizedFactsPreview) return null;
    const {
      summary: safeSummary,
      decisions: safeDecisions,
      items: safeItems,
      secondary: safeSecondary,
    } = sanitizedFactsPreview;

    return (
      <View
        style={[
          styles.card,
          { borderColor: palette.border, backgroundColor: palette.background, gap: 8 },
        ]}
      >
        <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
          {t('meetings.detail.followup.factsTitle')}
        </Text>
        {safeSummary.length > 0 ? <Body>{safeSummary}</Body> : null}
        {safeDecisions.length > 0 ? (
          <View style={{ gap: 4 }}>
            <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
              {t('meetings.detail.followup.factsDecisions')}
            </Text>
            {safeDecisions.map((decision, idx) => (
              <Body key={`dec-${idx}`}>{`- ${decision}`}</Body>
            ))}
          </View>
        ) : null}
        {safeItems.length > 0 ? (
          <View style={{ gap: 4 }}>
            <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
              {t('meetings.detail.followup.factsItems')}
            </Text>
            {safeItems.map((line, idx) => (
              <Body key={`item-${idx}`}>{`- ${line}`}</Body>
            ))}
          </View>
        ) : null}
        {safeSecondary ? (
          <View
            style={{
              gap: 6,
              borderTopWidth: 1,
              borderTopColor: palette.border,
              paddingTop: 8,
            }}
          >
            <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
              {t('meetings.detail.followup.secondaryFactsTitle', {
                language: versionLanguageLabel(safeSecondary.lang),
              })}
            </Text>
            {safeSecondary.summary.length > 0 ? <Body>{safeSecondary.summary}</Body> : null}
            {safeSecondary.decisions.map((decision, idx) => (
              <Body key={`sdec-${idx}`}>{`- ${decision}`}</Body>
            ))}
            {safeSecondary.items.map((line, idx) => (
              <Body key={`sitem-${idx}`}>{`- ${line}`}</Body>
            ))}
          </View>
        ) : null}
        <Body tone="muted">{t(noteKey)}</Body>
      </View>
    );
  }

  const waitingFallback =
    draftQuery.error !== null &&
    (fallbackStage !== stageChoice ||
      fallbackVersion !== effectiveVersionChoice ||
      fallbackBilingual !== effectiveBilingualChoice);

  const noteCharCount = Array.from(noteBody).length;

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
              <Title>{t('meetings.detail.followup.modalTitle')}</Title>
            </View>
            <LinkButton
              label={t('meetings.detail.followup.close')}
              onPress={handleRequestClose}
              disabled={busy}
            />
          </View>

          <Body tone="muted">{t('meetings.detail.followup.modalSubtitle')}</Body>

          {isReadOnly ? (
            <Banner tone="warn" accessibilityLiveRegion="polite">
              <Body tone="warning">{t('meetings.detail.followup.offlineNotice')}</Body>
            </Banner>
          ) : null}

          {versionNotice ? (
            <Banner tone="warn" accessibilityLiveRegion="polite">
              <Body tone="warning">{versionNotice}</Body>
            </Banner>
          ) : null}

          {!isReadOnly && sessionOnline && !accessRevoked && (draftQuery.isPending || waitingFallback) ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 12 }}>
              <ActivityIndicator
                color={palette.primary}
                accessibilityLabel={t('meetings.detail.followup.loading')}
              />
              <Body tone="muted">{t('meetings.detail.followup.loading')}</Body>
            </View>
          ) : null}

          {!isReadOnly &&
          sessionOnline &&
          !accessRevoked &&
          !waitingFallback &&
          draftQuery.error &&
          !isStaleSessionError(draftQuery.error) ? (
            <Banner tone="danger" accessibilityRole="alert" accessibilityLiveRegion="assertive">
              <Body tone="danger">
                {formatFollowupActionError({
                  reason: draftQuery.error.reason ?? 'refused',
                  retryAfterSeconds: draftQuery.error.retryAfterSeconds ?? null,
                })}
              </Body>
            </Banner>
          ) : null}

          {!isReadOnly && draft ? (
            <>
              {draft.hasPublished && draft.hasDraft ? (
                <View style={{ gap: 6 }}>
                  <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                    {t('meetings.detail.followup.stageLabel')}
                  </Text>
                  <View style={styles.actionsRow}>
                    <ChoiceChip
                      label={t('meetings.detail.followup.stagePublished')}
                      selected={effectiveStage === 'published'}
                      disabled={busy}
                      onPress={() => {
                        setVersionNotice(null);
                        setStageChoice('published');
                      }}
                    />
                    <ChoiceChip
                      label={t('meetings.detail.followup.stageDraft')}
                      selected={effectiveStage === 'draft'}
                      disabled={busy}
                      onPress={() => {
                        setVersionNotice(null);
                        setVersionChoice(undefined);
                        setBilingualChoice(false);
                        setStageChoice('draft');
                      }}
                    />
                  </View>
                </View>
              ) : null}

              {effectiveStage === 'published' && availableVersions.length > 0 ? (
                <View style={{ gap: 6 }}>
                  <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                    {t('meetings.detail.followup.versionLabel')}
                  </Text>
                  <View style={styles.actionsRow}>
                    <ChoiceChip
                      label={t('meetings.detail.followup.versionOriginal')}
                      selected={!effectiveBilingual && activeVersionLanguage === undefined}
                      disabled={busy}
                      onPress={() => {
                        setVersionNotice(null);
                        setBilingualChoice(false);
                        setVersionChoice(undefined);
                      }}
                    />
                    {availableVersions.map((lang) => (
                      <ChoiceChip
                        key={lang}
                        label={versionLanguageLabel(lang)}
                        selected={!effectiveBilingual && activeVersionLanguage === lang}
                        disabled={busy}
                        onPress={() => {
                          setVersionNotice(null);
                          setBilingualChoice(false);
                          setVersionChoice(lang);
                        }}
                      />
                    ))}
                    <ChoiceChip
                      label={t('meetings.detail.followup.versionBilingual')}
                      selected={effectiveBilingual}
                      disabled={busy}
                      onPress={() => {
                        setVersionNotice(null);
                        setStyle('structured');
                        setVersionChoice(undefined);
                        setBilingualChoice(true);
                      }}
                    />
                  </View>
                </View>
              ) : null}

              {effectiveStage === 'draft' ? (
                <Banner tone="warn" accessibilityLiveRegion="polite">
                  <Body tone="warning">{t('meetings.detail.followup.unpublishedNotice')}</Body>
                  <CheckboxRow
                    label={t('meetings.detail.followup.confirmUnpublished')}
                    checked={confirmUnpublished}
                    disabled={busy}
                    onToggle={() => {
                      setConfirmUnpublished((prev) => !prev);
                      setSendError(null);
                      touchIdempotencyKey();
                    }}
                  />
                </Banner>
              ) : null}

              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                  {t('meetings.detail.followup.styleLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  <ChoiceChip
                    label={t('meetings.detail.followup.styleStructured')}
                    selected={style === 'structured'}
                    disabled={busy}
                    onPress={() => {
                      setStyle('structured');
                      setSendError(null);
                      touchIdempotencyKey();
                    }}
                  />
                  <ChoiceChip
                    label={t('meetings.detail.followup.stylePersonalNote')}
                    selected={style === 'personal_note'}
                    disabled={busy}
                    onPress={() => {
                      setStyle('personal_note');
                      if (effectiveBilingual) {
                        setBilingualChoice(false);
                      }
                      setSendError(null);
                      touchIdempotencyKey();
                    }}
                  />
                </View>
              </View>

              <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 }]}>
                <SectionHeading>{t('meetings.detail.followup.wordsTitle')}</SectionHeading>

                <View style={{ gap: 4 }}>
                  <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                    {t('meetings.detail.followup.subjectLabel')}
                  </Text>
                  <TextInput
                    editable={!busy}
                    value={subject}
                    maxLength={FOLLOWUP_SUBJECT_MAX}
                    onChangeText={(next) => {
                      setSubject(next);
                      setSendError(null);
                      touchIdempotencyKey();
                    }}
                    placeholder={t('meetings.detail.followup.subjectPlaceholder')}
                    placeholderTextColor={palette.muted}
                    accessibilityLabel={t('meetings.detail.followup.subjectLabel')}
                    style={[
                      styles.input,
                      {
                        color: palette.text,
                        borderColor: palette.border,
                        backgroundColor: palette.background,
                      },
                    ]}
                  />
                </View>

                {style === 'structured' ? (
                  <>
                    <View style={{ gap: 4 }}>
                      <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                        {t('meetings.detail.followup.greetingLabel')}
                      </Text>
                      <TextInput
                        editable={!busy}
                        value={greeting}
                        maxLength={FOLLOWUP_GREETING_MAX}
                        onChangeText={(next) => {
                          setGreeting(next);
                          setSendError(null);
                          touchIdempotencyKey();
                        }}
                        placeholder={t('meetings.detail.followup.greetingPlaceholder')}
                        placeholderTextColor={palette.muted}
                        accessibilityLabel={t('meetings.detail.followup.greetingLabel')}
                        style={[
                          styles.input,
                          {
                            color: palette.text,
                            borderColor: palette.border,
                            backgroundColor: palette.background,
                          },
                        ]}
                      />
                    </View>

                    <View style={{ gap: 4 }}>
                      <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                        {t('meetings.detail.followup.leadLabel')}
                      </Text>
                      <TextInput
                        multiline
                        editable={!busy}
                        value={lead}
                        maxLength={FOLLOWUP_LEAD_MAX}
                        onChangeText={(next) => {
                          setLead(next);
                          setSendError(null);
                          touchIdempotencyKey();
                        }}
                        placeholder={t('meetings.detail.followup.leadPlaceholder')}
                        placeholderTextColor={palette.muted}
                        accessibilityLabel={t('meetings.detail.followup.leadLabel')}
                        textAlignVertical="top"
                        style={[
                          styles.input,
                          {
                            minHeight: 88,
                            color: palette.text,
                            borderColor: palette.border,
                            backgroundColor: palette.background,
                          },
                        ]}
                      />
                    </View>

                    {renderFactsPreview('meetings.detail.followup.factsStructuredNote')}

                    <View style={{ gap: 4 }}>
                      <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                        {t('meetings.detail.followup.closingLabel')}
                      </Text>
                      <TextInput
                        multiline
                        editable={!busy}
                        value={closing}
                        maxLength={FOLLOWUP_CLOSING_MAX}
                        onChangeText={(next) => {
                          setClosing(next);
                          setSendError(null);
                          touchIdempotencyKey();
                        }}
                        placeholder={t('meetings.detail.followup.closingPlaceholder')}
                        placeholderTextColor={palette.muted}
                        accessibilityLabel={t('meetings.detail.followup.closingLabel')}
                        textAlignVertical="top"
                        style={[
                          styles.input,
                          {
                            minHeight: 72,
                            color: palette.text,
                            borderColor: palette.border,
                            backgroundColor: palette.background,
                          },
                        ]}
                      />
                    </View>
                  </>
                ) : (
                  <>
                    <View style={{ gap: 4 }}>
                      <View style={styles.row}>
                        <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                          {t('meetings.detail.followup.noteBodyLabel')}
                        </Text>
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('meetings.detail.followup.noteBodyCount', {
                            count: String(noteCharCount),
                            max: String(FOLLOWUP_NOTE_MAX),
                          })}
                        </Text>
                      </View>
                      <TextInput
                        multiline
                        editable={!busy}
                        value={noteBody}
                        maxLength={FOLLOWUP_NOTE_MAX}
                        onChangeText={(next) => {
                          setNoteBody(next);
                          setSendError(null);
                          touchIdempotencyKey();
                        }}
                        placeholder={t('meetings.detail.followup.noteBodyPlaceholder')}
                        placeholderTextColor={palette.muted}
                        accessibilityLabel={t('meetings.detail.followup.noteBodyLabel')}
                        textAlignVertical="top"
                        style={[
                          styles.input,
                          {
                            minHeight: 168,
                            color: palette.text,
                            borderColor: palette.border,
                            backgroundColor: palette.background,
                          },
                        ]}
                      />
                      <Body tone="muted">{t('meetings.detail.followup.noteBodyHelp')}</Body>
                    </View>

                    {renderFactsPreview('meetings.detail.followup.factsCompareNote')}
                  </>
                )}
              </View>

              <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 }]}>
                <SectionHeading>{t('meetings.detail.followup.vyHeading')}</SectionHeading>
                {!aiEnabled ? (
                  <Body tone="muted">{t('meetings.detail.followup.aiOffNote')}</Body>
                ) : style === 'structured' ? (
                  <>
                    <TextInput
                      editable={!busy}
                      value={hint}
                      maxLength={FOLLOWUP_HINT_MAX}
                      onChangeText={(next) => {
                        setHint(next);
                        setWordingAnswer(null);
                        setWordingError(null);
                      }}
                      placeholder={t('meetings.detail.followup.hintPlaceholder')}
                      placeholderTextColor={palette.muted}
                      accessibilityLabel={t('meetings.detail.followup.hintLabel')}
                      style={[
                        styles.input,
                        {
                          color: palette.text,
                          borderColor: palette.border,
                          backgroundColor: palette.background,
                        },
                      ]}
                    />
                    <View style={styles.actionsRow}>
                      <SecondaryButton
                        label={
                          wordingPending
                            ? t('meetings.detail.followup.wordingLoading')
                            : t('meetings.detail.followup.wordingButton')
                        }
                        busy={wordingPending}
                        disabled={busy || reloading || fallbackBusy}
                        onPress={() => void handleAskVyWording()}
                      />
                      {beforeWording && fromVy ? (
                        <LinkButton
                          label={t('meetings.detail.followup.wordingUndo')}
                          disabled={busy}
                          onPress={() => {
                            setLead(beforeWording.lead);
                            setClosing(beforeWording.closing);
                            setBeforeWording(null);
                            setFromVy(false);
                            setReviewed(false);
                            setWordingAnswer(null);
                            touchIdempotencyKey();
                          }}
                        />
                      ) : null}
                    </View>
                    {wordingAnswer ? (
                      <Body tone="muted">{t(followupWordingStateKey(wordingAnswer.ai))}</Body>
                    ) : null}
                    {wordingError ? (
                      <Banner
                        tone="danger"
                        accessibilityRole="alert"
                        accessibilityLiveRegion="assertive"
                      >
                        <Body tone="danger">{wordingError}</Body>
                      </Banner>
                    ) : null}
                    {fromVy ? (
                      <Banner tone="warn" accessibilityLiveRegion="polite">
                        <Badge label={t('meetings.detail.followup.vyTaintedBadge')} tone="warn" />
                        <CheckboxRow
                          label={t('meetings.detail.followup.vyTaintedConfirm')}
                          checked={reviewed}
                          disabled={busy}
                          onToggle={() => {
                            setReviewed((prev) => !prev);
                            setSendError(null);
                            touchIdempotencyKey();
                          }}
                        />
                      </Banner>
                    ) : null}
                  </>
                ) : (
                  <>
                    {noteAiOff ? (
                      <Body tone="muted">{t('meetings.detail.followup.aiOffNote')}</Body>
                    ) : noteDisabledReason ? (
                      <Body tone="muted">
                        {noteDisabledReason === 'forbidden'
                          ? t('meetings.detail.followup.noteDisabledForbidden')
                          : noteDisabledReason === 'paused'
                            ? t('meetings.detail.followup.noteDisabledPaused')
                            : t('meetings.detail.followup.noteDisabledBudget')}
                      </Body>
                    ) : noteActionBlocked ? (
                      <Body tone="muted">{t('meetings.detail.followup.aiOffNote')}</Body>
                    ) : (
                      <>
                        <TextInput
                          editable={!busy}
                          value={noteHint}
                          maxLength={FOLLOWUP_HINT_MAX}
                          onChangeText={(next) => {
                            setNoteHint(next);
                            setNoteAnswer(null);
                            setNoteError(null);
                          }}
                          placeholder={t('meetings.detail.followup.hintPlaceholder')}
                          placeholderTextColor={palette.muted}
                          accessibilityLabel={t('meetings.detail.followup.hintLabel')}
                          style={[
                            styles.input,
                            {
                              color: palette.text,
                              borderColor: palette.border,
                              backgroundColor: palette.background,
                            },
                          ]}
                        />
                        <View style={styles.actionsRow}>
                          <SecondaryButton
                            label={
                              notePending
                                ? t('meetings.detail.followup.noteLoading')
                                : t('meetings.detail.followup.noteButton')
                            }
                            busy={notePending}
                            disabled={
                              busy ||
                              reloading ||
                              fallbackBusy ||
                              noteStatusQuery.isPending ||
                              noteActionBlocked
                            }
                            onPress={() => void handleGenerateVyNote()}
                          />
                          {beforeNote !== null && noteFromVy ? (
                            <LinkButton
                              label={t('meetings.detail.followup.noteUndo')}
                              disabled={busy}
                              onPress={() => {
                                setNoteBody(beforeNote);
                                setBeforeNote(null);
                                setNoteFromVy(false);
                                setNoteReviewed(false);
                                setNoteAnswer(null);
                                touchIdempotencyKey();
                              }}
                            />
                          ) : null}
                        </View>
                        {noteEstimateTokens !== null ? (
                          <Body tone="muted">
                            {noteFormattedCost
                              ? t('meetings.detail.followup.vyEstimateCost', {
                                  tokens: formatNumberForLocale(noteEstimateTokens, locale),
                                  cost: noteFormattedCost,
                                })
                              : t('meetings.detail.followup.vyEstimateTokens', {
                                  tokens: formatNumberForLocale(noteEstimateTokens, locale),
                                })}
                          </Body>
                        ) : null}
                      </>
                    )}
                    {noteAnswer ? (
                      <Body tone="muted">{t(followupNoteStateKey(noteAnswer.ai))}</Body>
                    ) : null}
                    {noteError ? (
                      <Banner
                        tone="danger"
                        accessibilityRole="alert"
                        accessibilityLiveRegion="assertive"
                      >
                        <Body tone="danger">{noteError}</Body>
                      </Banner>
                    ) : null}
                    {noteFromVy ? (
                      <Banner tone="warn" accessibilityLiveRegion="polite">
                        <Badge label={t('meetings.detail.followup.vyTaintedBadge')} tone="warn" />
                        <CheckboxRow
                          label={t('meetings.detail.followup.vyTaintedConfirm')}
                          checked={noteReviewed}
                          disabled={busy}
                          onToggle={() => {
                            setNoteReviewed((prev) => !prev);
                            setSendError(null);
                            touchIdempotencyKey();
                          }}
                        />
                      </Banner>
                    ) : null}
                  </>
                )}
              </View>

              <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 }]}>
                <SectionHeading>
                  {t('meetings.detail.followup.recipientsTitle', {
                    count: String(recipientClassification.picked.length),
                    max: String(FOLLOWUP_RECIPIENTS_MAX),
                  })}
                </SectionHeading>

                {draft.recipients.length === 0 && extraEmails.length === 0 ? (
                  <Body tone="muted">
                    {effectiveStage === 'draft'
                      ? t('meetings.detail.followup.noRecipientsDraft')
                      : t('meetings.detail.followup.noRecipients')}
                  </Body>
                ) : null}

                {draft.recipients.map((recipient) => {
                  const selected = chosenEmails.includes(recipient.email);
                  const recipientLabel = formatFollowupRecipientLabel(
                    recipient.name,
                    recipient.email,
                  );
                  return (
                    <View key={recipient.email} style={{ gap: 4 }}>
                      <CheckboxRow
                        label={recipientLabel}
                        checked={selected}
                        disabled={busy}
                        onToggle={() => handleToggleRecipient(recipient.email)}
                      />
                      {recipient.alreadySent ? (
                        <View style={{ alignSelf: 'flex-start', paddingLeft: 32 }}>
                          <Badge label={t('meetings.detail.followup.alreadySentBadge')} tone="warn" />
                        </View>
                      ) : null}
                      {recipient.external === true ? (
                        <View style={{ alignSelf: 'flex-start', paddingLeft: 32 }}>
                          <Badge label={t('meetings.detail.followup.externalBadge')} tone="warn" />
                        </View>
                      ) : null}
                      {selected && recipientClassification.outsiders.includes(recipient.email) ? (
                        <View style={{ paddingLeft: 24 }}>
                          <CheckboxRow
                            label={t('meetings.detail.followup.confirmExternal', {
                              email: sanitizeHermesDisplayLine(recipient.email) || recipient.email,
                            })}
                            checked={confirmedOutsiders.includes(recipient.email)}
                            disabled={busy}
                            onToggle={() => handleToggleOutsiderConfirm(recipient.email)}
                          />
                        </View>
                      ) : null}
                    </View>
                  );
                })}

                {extraEmails.map((email) => {
                  const selected = chosenEmails.includes(email);
                  const isOwnRecorderEmail =
                    normalizedRecorderEmail !== null && email === normalizedRecorderEmail;
                  const isOutsider = recipientClassification.outsiders.includes(email);
                  const safeEmailDisplay = sanitizeHermesDisplayLine(email) || email;
                  return (
                    <View key={email} style={{ gap: 4 }}>
                      <CheckboxRow
                        label={safeEmailDisplay}
                        checked={selected}
                        disabled={busy}
                        onToggle={() => handleToggleRecipient(email)}
                      />
                      {!isOwnRecorderEmail ? (
                        <View style={{ alignSelf: 'flex-start', paddingLeft: 32 }}>
                          <Badge label={t('meetings.detail.followup.outsiderBadge')} tone="warn" />
                        </View>
                      ) : null}
                      {selected && isOutsider ? (
                        <View style={{ paddingLeft: 24 }}>
                          <CheckboxRow
                            label={t('meetings.detail.followup.confirmOutsider', {
                              email: safeEmailDisplay,
                            })}
                            checked={confirmedOutsiders.includes(email)}
                            disabled={busy}
                            onToggle={() => handleToggleOutsiderConfirm(email)}
                          />
                        </View>
                      ) : null}
                    </View>
                  );
                })}

                <View style={{ gap: 6, paddingTop: 4 }}>
                  <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                    {t('meetings.detail.followup.addAddressLabel')}
                  </Text>
                  <TextInput
                    editable={!busy}
                    value={extraText}
                    maxLength={254}
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType="email-address"
                    onChangeText={(next) => {
                      setExtraText(next);
                      setExtraErrorText(null);
                    }}
                    onSubmitEditing={handleAddExtraEmail}
                    placeholder={t('meetings.detail.followup.addAddressPlaceholder')}
                    placeholderTextColor={palette.muted}
                    accessibilityLabel={t('meetings.detail.followup.addAddressLabel')}
                    style={[
                      styles.input,
                      {
                        color: palette.text,
                        borderColor: palette.border,
                        backgroundColor: palette.background,
                      },
                    ]}
                  />
                  <View style={{ alignSelf: 'flex-start' }}>
                    <SecondaryButton
                      label={t('meetings.detail.followup.addAddressButton')}
                      disabled={busy || !hasVisibleHermesText(extraText)}
                      onPress={handleAddExtraEmail}
                    />
                  </View>
                  {extraErrorText ? (
                    <Banner
                      tone="danger"
                      accessibilityRole="alert"
                      accessibilityLiveRegion="assertive"
                    >
                      <Body tone="danger">{extraErrorText}</Body>
                    </Banner>
                  ) : null}
                </View>

                {askRepeat ? (
                  <Banner tone="warn" accessibilityLiveRegion="polite">
                    <CheckboxRow
                      label={t('meetings.detail.followup.confirmRepeat', {
                        count: String(Math.max(recipientClassification.repeats.length, 1)),
                      })}
                      checked={confirmRepeat}
                      disabled={busy}
                      onToggle={() => {
                        setConfirmRepeat((prev) => !prev);
                        setSendError(null);
                        touchIdempotencyKey();
                      }}
                    />
                  </Banner>
                ) : null}
              </View>

              <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 }]}>
                <Body tone={safeSendsLeft === 0 ? 'warning' : 'muted'}>
                  {safeSendsLeft === 0
                    ? t('meetings.detail.followup.limitReached')
                    : t('meetings.detail.followup.sendsLeft', {
                        count: formatNumberForLocale(safeSendsLeft, locale),
                      })}
                </Body>

                {staleRequired ? (
                  <Banner tone="warn" accessibilityRole="alert" accessibilityLiveRegion="assertive">
                    <Body tone="warning">{t('meetings.detail.followup.staleTitle')}</Body>
                    <View style={{ alignSelf: 'flex-start' }}>
                      <SecondaryButton
                        label={t('meetings.detail.followup.reloadButton')}
                        busy={reloading || draftQuery.isFetching}
                        disabled={busy || reloading || fallbackBusy || draftQuery.isFetching}
                        onPress={() => void handleReloadDraft()}
                      />
                    </View>
                  </Banner>
                ) : null}

                {sendError ? (
                  <Banner
                    tone="danger"
                    accessibilityRole="alert"
                    accessibilityLiveRegion="assertive"
                  >
                    <Body tone="danger">{sendError}</Body>
                  </Banner>
                ) : null}

                <PrimaryButton
                  label={
                    sending
                      ? t('meetings.detail.followup.sending')
                      : t('meetings.detail.followup.sendButton', {
                          count: String(recipientClassification.picked.length),
                        })
                  }
                  busy={sending}
                  disabled={
                    busy ||
                    reloading ||
                    fallbackBusy ||
                    isReadOnly ||
                    draftQuery.isFetching ||
                    staleRequired ||
                    !sendValidation?.ok
                  }
                  onPress={() => void handleSendEmail()}
                />
              </View>
            </>
          ) : null}

          {plainTextFallback.length > 0 ? (
            <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 }]}>
              <SectionHeading>{t('meetings.detail.followup.fallbackHeading')}</SectionHeading>
              <Body tone="muted">{t('meetings.detail.followup.fallbackNote')}</Body>
              <View style={styles.actionsRow}>
                <SecondaryButton
                  label={
                    copiedFallback
                      ? t('meetings.detail.followup.copiedButton')
                      : t('meetings.detail.followup.copyButton')
                  }
                  disabled={busy || reloading || fallbackBusy}
                  onPress={() => void handleCopyFallback()}
                />
                <SecondaryButton
                  label={t('meetings.detail.followup.shareButton')}
                  disabled={busy || reloading || fallbackBusy}
                  onPress={() => void handleShareFallback()}
                />
              </View>
              {fallbackFeedback ? (
                <Banner
                  tone={fallbackFeedback.tone === 'danger' ? 'danger' : 'info'}
                  accessibilityRole={fallbackFeedback.tone === 'danger' ? 'alert' : 'summary'}
                  accessibilityLiveRegion={
                    fallbackFeedback.tone === 'danger' ? 'assertive' : 'polite'
                  }
                >
                  <Body tone={fallbackFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                    {fallbackFeedback.text}
                  </Body>
                </Banner>
              ) : null}
            </View>
          ) : null}
        </ScrollView>
      </View>
    </Modal>
  );
}
