// SPDX-License-Identifier: AGPL-3.0-only
// Draft-only bulk exact-word replace & optional Vy look-alikes workbench modal (issue #9709, Refs #4889, Slice 3r):
// strictly recorder-only, non-viewer, online, draft transcript stage. Deterministic exact-word preview & replace
// (`wordMatches` + `replaceWord` + immediate offline `meetingsCache` eviction) works 100% with AI off; optional
// on-demand Vy look-alike suggestions (`wordLookalikesStatus` + `wordLookalikes`) are clearly marked tainted and
// never auto-apply without explicit human line selection and confirmation.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { deviceCrypto } from '../../platform/crypto.ts';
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
import { createIdempotencyKey, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  fetchWordLookalikeSuggestions,
  loadWordLookalikesStatus,
  previewDraftWordMatches,
  replaceDraftTranscriptWord,
  type MeetingActionFailureReason,
} from './actions.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  buildTranscriptReplaceWordPayload,
  buildTranscriptWordLookalikesInput,
  buildTranscriptWordMatchesInput,
  canBulkReplaceDraftTranscript,
  clearRevokedMeetingsQueries,
  formatAskEstimateCost,
  formatTranscriptClock,
  invalidateMeetingQueriesAfterWordReplace,
  lookalikeErrorCodeMessageKey,
  safeMeetingErrorKey,
  selectedMatchesAtSameVersion,
  summarizeWordMatches,
  TRANSCRIPT_REPLACE_MAX,
  TRANSCRIPT_WORD_MAX,
  type MeetingTranscriptSegment,
  type MeetingTranscriptWordLookalike,
  type MeetingTranscriptWordLookalikesAnswer,
  type MeetingTranscriptWordLookalikesStatus,
  type MeetingTranscriptWordMatch,
  type WordReplaceValidationError,
} from './model.ts';

export interface DraftWordReplaceModalProps {
  visible: boolean;
  meetingId: string;
  segments: readonly MeetingTranscriptSegment[];
  transcriptStage: string | null | undefined;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  isRecorder: boolean;
  aiEnabled: boolean;
  isReadOnly: boolean;
  accessRevoked: boolean;
  onClose: () => void;
  onReplaced: (result: { segments: number; occurrences: number }) => Promise<void> | void;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  isStaleSession?: true;
  scope?: string;
  epoch?: number;
};

function createStaleSessionError(): QueryReasonError {
  return Object.assign(new Error('stale-session'), {
    isStaleSession: true as const,
  });
}

export const VY_SUGGESTIONS_MAX = 20;
const WORD_REPLACE_RETRY_AFTER_MAX_SECONDS = 86_400;

function hasNonBlankScopePart(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function hasValidDraftWordReplaceScope(scope: {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
}): boolean {
  return (
    hasNonBlankScopePart(scope.serverUrl) &&
    hasNonBlankScopePart(scope.orgSlug) &&
    hasNonBlankScopePart(scope.userId)
  );
}

export function hasMatchingBoundUser(
  bound: string | null,
  userId: string | null,
  serverUrl: string,
  orgSlug: string,
): boolean {
  return hasValidDraftWordReplaceScope({ serverUrl, orgSlug, userId }) && bound === userId;
}

export function normalizeNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  const floored = Math.floor(value);
  return Number.isSafeInteger(floored) ? floored : 0;
}

export function computeVyEstimateTokens(
  estimate: MeetingTranscriptWordLookalikesStatus['estimate'],
): number | null {
  if (!estimate) return null;
  const { inputTokens, outputTokens } = estimate;
  if (
    typeof inputTokens !== 'number' ||
    typeof outputTokens !== 'number' ||
    !Number.isFinite(inputTokens) ||
    !Number.isFinite(outputTokens) ||
    inputTokens < 0 ||
    outputTokens < 0
  ) {
    return null;
  }
  const total = Math.trunc(inputTokens) + Math.trunc(outputTokens);
  return Number.isSafeInteger(total) && total >= 0 ? total : null;
}

export function normalizeVySuggestionKey(rawToken: unknown): string {
  return sanitizeHermesDisplayLine(rawToken);
}

export interface NormalizedVySuggestion {
  key: string;
  displayToken: string;
  candidate: MeetingTranscriptWordLookalike;
}

export function selectVisibleVySuggestions(
  suggestions: readonly MeetingTranscriptWordLookalike[] | null | undefined,
  dismissedKeys: ReadonlySet<string>,
  maxItems: number = VY_SUGGESTIONS_MAX,
): NormalizedVySuggestion[] {
  const cap = normalizeNonNegativeInt(maxItems);
  if (!Array.isArray(suggestions) || suggestions.length === 0 || cap === 0) {
    return [];
  }
  const normalizedDismissed = new Set<string>();
  for (const token of dismissedKeys) {
    const key = normalizeVySuggestionKey(token);
    if (key.length > 0) normalizedDismissed.add(key);
  }
  const seen = new Set<string>();
  const out: NormalizedVySuggestion[] = [];
  for (const candidate of suggestions) {
    if (out.length >= cap) break;
    if (!candidate || typeof candidate.token !== 'string') continue;
    const key = normalizeVySuggestionKey(candidate.token);
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    if (normalizedDismissed.has(key)) continue;
    out.push({ key, displayToken: key, candidate });
  }
  return out;
}

function summarizeSafeWordMatches(
  matches: readonly MeetingTranscriptWordMatch[] | null | undefined,
  selectedVersions?: ReadonlyMap<string, string>,
) {
  if (!Array.isArray(matches) || matches.length === 0) {
    return {
      totalLines: 0,
      totalOccurrences: 0,
      selectedLines: 0,
      selectedOccurrences: 0,
    };
  }
  return summarizeWordMatches(
    matches.map((match) => ({
      ...match,
      occurrences: normalizeNonNegativeInt(match.occurrences),
    })),
    selectedVersions,
  );
}

interface PreviewState {
  from: string;
  matches: MeetingTranscriptWordMatch[];
  capped: boolean;
  fromVyCandidate: boolean;
}

function wordValidationMessage(reason: WordReplaceValidationError): string {
  switch (reason) {
    case 'from-empty':
      return t('meetings.detail.wordReplace.validation.fromEmpty');
    case 'to-empty':
      return t('meetings.detail.wordReplace.validation.toEmpty');
    case 'word-too-long':
      return t('meetings.detail.wordReplace.validation.wordTooLong', {
        max: String(TRANSCRIPT_WORD_MAX),
      });
    case 'word-invalid':
      return t('meetings.detail.wordReplace.validation.wordInvalid');
    case 'unchanged':
      return t('meetings.detail.wordReplace.validation.unchanged');
    case 'no-selection':
      return t('meetings.detail.wordReplace.validation.noSelection');
    case 'invalid-meeting':
      return t('meetings.detail.error.invalidInput');
  }
}

function formatWordReplaceError(outcome: {
  reason: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
}): string {
  if (outcome.reason === 'speaker-redaction-forged') {
    return t('meetings.detail.wordReplace.error.redactionForged');
  }
  if (
    (outcome.reason === 'rate-limited' || outcome.reason === 'word-lookalikes-busy') &&
    typeof outcome.retryAfterSeconds === 'number' &&
    Number.isFinite(outcome.retryAfterSeconds) &&
    outcome.retryAfterSeconds > 0
  ) {
    const seconds = Math.min(
      WORD_REPLACE_RETRY_AFTER_MAX_SECONDS,
      Math.ceil(outcome.retryAfterSeconds),
    );
    return t('meetings.detail.error.rateLimitedWait', {
      seconds: String(seconds),
    });
  }
  return t(safeMeetingErrorKey(outcome.reason));
}

function vyBlockedStatusKey(
  reason: MeetingTranscriptWordLookalikesStatus['reason'],
):
  | 'meetings.detail.wordReplace.vyStatus.transcribing'
  | 'meetings.detail.wordReplace.vyStatus.paused'
  | 'meetings.detail.wordReplace.vyStatus.budget'
  | 'meetings.detail.wordReplace.vyStatus.forbidden'
  | 'meetings.detail.wordReplace.vyStatus.tooLong'
  | null {
  switch (reason) {
    case 'transcribing':
      return 'meetings.detail.wordReplace.vyStatus.transcribing';
    case 'paused':
      return 'meetings.detail.wordReplace.vyStatus.paused';
    case 'budget':
      return 'meetings.detail.wordReplace.vyStatus.budget';
    case 'forbidden':
      return 'meetings.detail.wordReplace.vyStatus.forbidden';
    case 'too_long':
      return 'meetings.detail.wordReplace.vyStatus.tooLong';
    default:
      return null;
  }
}

export function DraftWordReplaceModal(props: DraftWordReplaceModalProps) {
  const {
    visible,
    meetingId,
    segments,
    transcriptStage,
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    isRecorder,
    aiEnabled,
    isReadOnly,
    accessRevoked,
    onClose,
    onReplaced,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;

  const [fromInput, setFromInput] = useState('');
  const [toInput, setToInput] = useState('');
  const [previewState, setPreviewState] = useState<PreviewState | null>(null);
  const [selectedVersions, setSelectedVersions] = useState<Map<string, string>>(() => new Map());
  const [previewing, setPreviewing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [appliedBanner, setAppliedBanner] = useState<string | null>(null);

  const [vyLoading, setVyLoading] = useState(false);
  const [vyError, setVyError] = useState<string | null>(null);
  const [vyAnswer, setVyAnswer] = useState<MeetingTranscriptWordLookalikesAnswer | null>(null);
  const [vyForTo, setVyForTo] = useState('');
  const [dismissedTokens, setDismissedTokens] = useState<ReadonlySet<string>>(() => new Set());

  const hasDraftSegments = useMemo(
    () => segments.some((seg) => seg.stage === 'draft'),
    [segments],
  );

  const hasValidUserId = hasValidDraftWordReplaceScope({ serverUrl, orgSlug, userId });

  const isOpen =
    visible &&
    hasValidUserId &&
    canBulkReplaceDraftTranscript({
      role,
      isRecorder,
      transcriptStage,
      isReadOnly,
      accessRevoked,
      hasDraftSegments,
    });

  const lookalikesStatusQueryKey = useMemo(
    () =>
      ['meetings', 'word-lookalikes-status', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const visibleRef = useRef(visible);
  const isOpenRef = useRef(isOpen);
  const scopeRef = useRef(currentScope);
  const onCloseRef = useRef(onClose);
  const onReplacedRef = useRef(onReplaced);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const idempotencyKeyRef = useRef<string>(createIdempotencyKey(deviceCrypto));
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);

  const purgeLookalikesStatusQuery = useCallback(
    (includeRevokedMeetingsScope: boolean) => {
      void qc
        .cancelQueries({ queryKey: lookalikesStatusQueryKey, exact: true })
        .catch(() => undefined);
      qc.removeQueries({ queryKey: lookalikesStatusQueryKey, exact: true });
      if (includeRevokedMeetingsScope) {
        clearRevokedMeetingsQueries(qc, { serverUrl, orgSlug });
      }
    },
    [qc, lookalikesStatusQueryKey, serverUrl, orgSlug],
  );

  const wipeModalState = useCallback(() => {
    actingRef.current = false;
    requestSeqRef.current += 1;
    idempotencyKeyRef.current = createIdempotencyKey(deviceCrypto);
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    if (!mountedRef.current) return;
    setFromInput('');
    setToInput('');
    setPreviewState(null);
    setSelectedVersions(new Map());
    setPreviewing(false);
    setApplying(false);
    setValidationError(null);
    setSubmitError(null);
    setAppliedBanner(null);
    setVyLoading(false);
    setVyError(null);
    setVyAnswer(null);
    setVyForTo('');
    setDismissedTokens(new Set());
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      wipeModalState();
    };
  }, [wipeModalState]);

  useEffect(() => {
    visibleRef.current = visible;
  }, [visible]);

  useEffect(() => {
    isOpenRef.current = isOpen;
  }, [isOpen]);

  useEffect(() => {
    scopeRef.current = currentScope;
  }, [currentScope]);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    onReplacedRef.current = onReplaced;
  }, [onReplaced]);

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
  }, [onScopeRevoked]);

  useEffect(() => {
    onMeetingNotFoundRef.current = onMeetingNotFound;
  }, [onMeetingNotFound]);

  useEffect(() => {
    wipeModalState();
  }, [visible, isOpen, currentScope, wipeModalState]);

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
        hasMatchingBoundUser(bound, userId, serverUrl, orgSlug);
      if (!stillValid) {
        purgeLookalikesStatusQuery(false);
        wipeModalState();
        if (mountedRef.current && visibleRef.current) {
          onCloseRef.current();
        }
      }
    });
  }, [serverUrl, orgSlug, userId, purgeLookalikesStatusQuery, wipeModalState]);

  const segmentById = useMemo(
    () => new Map(segments.map((seg) => [seg.id, seg])),
    [segments],
  );

  function isSameReadableTenantSessionEpoch(startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      hasMatchingBoundUser(bound, userId, serverUrl, orgSlug)
    );
  }

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    const cur = session.state();
    return cur.status === 'active' && !cur.readOnly && isSameReadableTenantSessionEpoch(startEpoch);
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      isSameTenantSessionEpoch(startEpoch)
    );
  }

  function reportScopedKernelError(
    startEpoch: number,
    err: unknown,
    options?: { signal?: AbortSignal; activeScope?: string },
  ): void {
    if (options?.signal?.aborted) return;
    if (options?.activeScope !== undefined && scopeRef.current !== options.activeScope) return;
    if (!isSameReadableTenantSessionEpoch(startEpoch)) return;
    void session.reportKernelError(err);
  }

  const currentSessionState = session.state();
  const hasStrictSessionBinding =
    currentSessionState.status === 'active' &&
    !currentSessionState.readOnly &&
    currentSessionState.serverUrl === serverUrl &&
    currentSessionState.orgSlug === orgSlug &&
    hasMatchingBoundUser(session.boundUserId(), userId, serverUrl, orgSlug);

  const lookalikesStatusQuery = useQuery<MeetingTranscriptWordLookalikesStatus, QueryReasonError>({
    queryKey: lookalikesStatusQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = currentScope;
      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw createStaleSessionError();
      }
      const outcome = await loadWordLookalikesStatus(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => reportScopedKernelError(startEpoch, err, { signal, activeScope }),
        },
        {
          meetingId,
          role,
          isRecorder,
          transcriptStage,
          hasDraftSegments,
          aiEnabled,
        },
      );
      if (
        signal.aborted ||
        !mountedRef.current ||
        !isOpenRef.current ||
        scopeRef.current !== activeScope ||
        !isSameTenantSessionEpoch(startEpoch)
      ) {
        throw createStaleSessionError();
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
    enabled: isOpen && aiEnabled && !isReadOnly && hasStrictSessionBinding,
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const vyStatus = lookalikesStatusQuery.data ?? null;
  const vyStatusRef = useRef<MeetingTranscriptWordLookalikesStatus | null>(vyStatus);

  useEffect(() => {
    vyStatusRef.current = vyStatus;
  }, [vyStatus]);

  useEffect(() => {
    const err = lookalikesStatusQuery.error;
    if (!err || err.isStaleSession === true) {
      revokedErrRef.current = null;
      notFoundErrRef.current = null;
      return;
    }
    if (!isOpen || !mountedRef.current) {
      return;
    }
    const cur = session.state();
    const bound = session.boundUserId();
    const sessionValid =
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      hasMatchingBoundUser(bound, userId, serverUrl, orgSlug);
    const errMatchesScope =
      (err.scope === undefined || err.scope === currentScope) &&
      (err.epoch === undefined || meetingsCache.epoch() === err.epoch);
    if (!sessionValid || !errMatchesScope) {
      return;
    }
    if (err.reason === 'module-disabled' || err.reason === 'auth') {
      if (revokedErrRef.current !== err) {
        revokedErrRef.current = err;
        purgeLookalikesStatusQuery(true);
        onCloseRef.current();
        onScopeRevokedRef.current();
      }
    } else {
      revokedErrRef.current = null;
    }
    if (err.reason === 'not-found') {
      if (notFoundErrRef.current !== err) {
        notFoundErrRef.current = err;
        purgeLookalikesStatusQuery(false);
        onCloseRef.current();
        onMeetingNotFoundRef.current();
      }
    } else {
      notFoundErrRef.current = null;
    }
  }, [
    lookalikesStatusQuery.error,
    isOpen,
    currentScope,
    serverUrl,
    orgSlug,
    userId,
    purgeLookalikesStatusQuery,
  ]);

  function handleRequestClose() {
    if (actingRef.current || applying || previewing || vyLoading) return;
    actingRef.current = false;
    requestSeqRef.current += 1;
    onClose();
  }

  async function runPreview(
    rawFrom: string,
    options?: {
      preserveSelection?: Map<string, string>;
      preserveSubmitError?: boolean;
      preserveAppliedBanner?: boolean;
      fromVyCandidate?: boolean;
    },
  ) {
    if (!isOpen || !mountedRef.current || actingRef.current) return;
    const startEpoch = meetingsCache.epoch();
    if (!isSameTenantSessionEpoch(startEpoch)) return;
    const validated = buildTranscriptWordMatchesInput({ meetingId, rawFrom });
    if (!validated.ok) {
      setValidationError(wordValidationMessage(validated.reason));
      setSubmitError(null);
      return;
    }

    const activeScope = currentScope;
    const seq = ++requestSeqRef.current;
    actingRef.current = true;
    setPreviewing(true);
    setValidationError(null);
    if (!options?.preserveSubmitError) {
      setSubmitError(null);
    }
    if (!options?.preserveAppliedBanner) {
      setAppliedBanner(null);
    }

    try {
      const outcome = await previewDraftWordMatches(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => reportScopedKernelError(startEpoch, err, { activeScope }),
        },
        {
          meetingId,
          rawFrom: validated.payload.from,
          role,
          isRecorder,
          transcriptStage,
          hasDraftSegments,
        },
      );

      if (!outcome.ok && isSameReadableTenantSessionEpoch(startEpoch)) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeLookalikesStatusQuery(true);
        } else if (outcome.reason === 'not-found') {
          purgeLookalikesStatusQuery(false);
        }
      }

      if (!isSameTenantEpoch(activeScope, startEpoch) || requestSeqRef.current !== seq) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onCloseRef.current();
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          onCloseRef.current();
          onMeetingNotFoundRef.current();
          return;
        }
        setSubmitError(formatWordReplaceError(outcome));
        return;
      }

      idempotencyKeyRef.current = createIdempotencyKey(deviceCrypto);
      setPreviewState({
        from: validated.payload.from,
        matches: outcome.value.matches,
        capped: outcome.value.capped,
        fromVyCandidate: options?.fromVyCandidate === true,
      });

      if (options?.preserveSelection) {
        setSelectedVersions(
          selectedMatchesAtSameVersion(
            options.preserveSelection,
            outcome.value.matches.filter((match) => segmentById.has(match.segmentId)),
          ),
        );
      } else {
        setSelectedVersions(
          new Map(
            outcome.value.matches
              .filter((match) => segmentById.has(match.segmentId))
              .map((match) => [match.segmentId, match.version]),
          ),
        );
      }
    } finally {
      if (scopeRef.current === activeScope && requestSeqRef.current === seq) {
        actingRef.current = false;
        if (mountedRef.current) {
          setPreviewing(false);
        }
      }
    }
  }

  async function handleConfirmReplace() {
    if (!isOpen || !mountedRef.current || actingRef.current || !previewState) return;
    const startEpoch = meetingsCache.epoch();
    if (!isSameTenantSessionEpoch(startEpoch)) return;

    const built = buildTranscriptReplaceWordPayload({
      meetingId,
      rawFrom: previewState.from,
      rawTo: toInput,
      matches: previewState.matches,
      selectedVersions,
      idempotencyKey: idempotencyKeyRef.current,
    });
    if (!built.ok) {
      setValidationError(wordValidationMessage(built.reason));
      setSubmitError(null);
      return;
    }

    const activeScope = currentScope;
    const seq = ++requestSeqRef.current;
    const snapshotPreview = previewState;
    const snapshotSelection = new Map(selectedVersions);
    const snapshotKey = idempotencyKeyRef.current;
    actingRef.current = true;
    setApplying(true);
    setValidationError(null);
    setSubmitError(null);
    setAppliedBanner(null);

    let shouldRefetchCapped = false;
    let shouldReloadAfterDrift = false;

    try {
      const outcome = await replaceDraftTranscriptWord(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => reportScopedKernelError(startEpoch, err, { activeScope }),
        },
        {
          meetingId,
          rawFrom: snapshotPreview.from,
          rawTo: toInput,
          matches: snapshotPreview.matches,
          selectedVersions: snapshotSelection,
          confirmed: true,
          idempotencyKey: snapshotKey,
          role,
          isRecorder,
          transcriptStage,
          hasDraftSegments,
        },
      );

      if (!outcome.ok) {
        if (isSameReadableTenantSessionEpoch(startEpoch)) {
          if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
            purgeLookalikesStatusQuery(true);
          } else if (outcome.reason === 'not-found') {
            purgeLookalikesStatusQuery(false);
          }
        }
        // Keep the same idempotencyKey on transient offline/network drops so a retry replays cleanly;
        // rotate on deterministic/domain/stale refusals before the recorder submits a revised batch.
        if (
          outcome.reason !== 'offline' &&
          isSameTenantEpoch(activeScope, startEpoch) &&
          requestSeqRef.current === seq
        ) {
          idempotencyKeyRef.current = createIdempotencyKey(deviceCrypto);
        }
        if (
          (outcome.reason === 'transcript-segment-stale' ||
            outcome.reason === 'transcript-word-not-found' ||
            outcome.reason === 'transcript-segment-not-found') &&
          isSameReadableTenantSessionEpoch(startEpoch)
        ) {
          void invalidateMeetingQueriesAfterWordReplace(qc, {
            serverUrl,
            orgSlug,
            userId,
            meetingId,
          }).catch(() => undefined);
          shouldReloadAfterDrift = true;
        }
        if (isSameTenantEpoch(activeScope, startEpoch) && requestSeqRef.current === seq) {
          if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
            shouldReloadAfterDrift = false;
            onCloseRef.current();
            onScopeRevokedRef.current();
          } else if (outcome.reason === 'not-found') {
            shouldReloadAfterDrift = false;
            onCloseRef.current();
            onMeetingNotFoundRef.current();
          } else {
            setSubmitError(formatWordReplaceError(outcome));
          }
        } else {
          shouldReloadAfterDrift = false;
        }
      } else {
        const safeReplacedSegments = normalizeNonNegativeInt(outcome.value.segments);
        const safeReplacedOccurrences = normalizeNonNegativeInt(outcome.value.occurrences);
        // Immediately evict offline `meetingsCache` and refresh draft transcript state so pre-edit
        // text never lingers offline, even if the modal unmounts or connectivity drops mid-request.
        if (isSameReadableTenantSessionEpoch(startEpoch)) {
          await meetingsCache
            .evictMeeting({
              serverUrl,
              orgSlug,
              userId,
              meetingId,
              expectedEpoch: startEpoch,
            })
            .catch(() => undefined);
          if (isSameReadableTenantSessionEpoch(startEpoch)) {
            const curSession = session.state();
            const flippedOffline = curSession.status === 'active' && curSession.readOnly;
            await invalidateMeetingQueriesAfterWordReplace(qc, {
              serverUrl,
              orgSlug,
              userId,
              meetingId,
              removeCachedMeetingData: flippedOffline,
            }).catch(() => undefined);
          }
          if (isSameTenantEpoch(activeScope, startEpoch) && requestSeqRef.current === seq) {
            try {
              await onReplacedRef.current({
                segments: safeReplacedSegments,
                occurrences: safeReplacedOccurrences,
              });
            } catch {
              // Parent callback errors must not skip post-replace cleanup or leave the modal stuck.
            }
          }
        }

        if (isSameTenantEpoch(activeScope, startEpoch) && requestSeqRef.current === seq) {
          idempotencyKeyRef.current = createIdempotencyKey(deviceCrypto);
          setAppliedBanner(
            t('meetings.detail.wordReplace.appliedSuccess', {
              occurrences: String(safeReplacedOccurrences),
              segments: String(safeReplacedSegments),
            }),
          );
          // Clear Vy candidates because segment versions changed after replacement.
          setVyAnswer(null);
          setVyError(null);
          if (snapshotPreview.capped) {
            shouldRefetchCapped = true;
          } else {
            setPreviewState(null);
            setSelectedVersions(new Map());
          }
        }
      }
    } finally {
      if (scopeRef.current === activeScope && requestSeqRef.current === seq) {
        actingRef.current = false;
        if (mountedRef.current) {
          setApplying(false);
        }
      }
    }

    if (
      shouldRefetchCapped &&
      isSameTenantEpoch(activeScope, startEpoch) &&
      requestSeqRef.current === seq
    ) {
      await runPreview(snapshotPreview.from, {
        preserveAppliedBanner: true,
        fromVyCandidate: snapshotPreview.fromVyCandidate,
      });
    } else if (
      shouldReloadAfterDrift &&
      isSameTenantEpoch(activeScope, startEpoch) &&
      requestSeqRef.current === seq
    ) {
      await runPreview(snapshotPreview.from, {
        preserveSelection: snapshotSelection,
        preserveSubmitError: true,
        fromVyCandidate: snapshotPreview.fromVyCandidate,
      });
    }
  }

  async function handleAskVyLookalikes() {
    if (
      !isOpen ||
      !aiEnabled ||
      vyStatus?.available !== true ||
      vyStatusRef.current?.available !== true ||
      !mountedRef.current ||
      actingRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    if (!isSameTenantSessionEpoch(startEpoch)) return;
    const validated = buildTranscriptWordLookalikesInput({
      meetingId,
      rawFrom: fromInput,
      rawTo: toInput,
    });
    if (!validated.ok) {
      setValidationError(wordValidationMessage(validated.reason));
      setVyError(null);
      return;
    }

    const activeScope = currentScope;
    const seq = ++requestSeqRef.current;
    actingRef.current = true;
    setVyLoading(true);
    setValidationError(null);
    setVyError(null);
    setVyAnswer(null);
    setDismissedTokens(new Set());

    let revokedScope = false;
    let missingMeeting = false;

    try {
      const outcome = await fetchWordLookalikeSuggestions(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => reportScopedKernelError(startEpoch, err, { activeScope }),
        },
        {
          meetingId,
          rawFrom: validated.payload.from,
          rawTo: validated.payload.to,
          role,
          isRecorder,
          transcriptStage,
          hasDraftSegments,
          aiEnabled,
        },
      );

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          revokedScope = true;
          if (isSameReadableTenantSessionEpoch(startEpoch)) {
            purgeLookalikesStatusQuery(true);
          }
        } else if (outcome.reason === 'not-found') {
          missingMeeting = true;
          if (isSameReadableTenantSessionEpoch(startEpoch)) {
            purgeLookalikesStatusQuery(false);
          }
        }
      }

      if (!isSameTenantEpoch(activeScope, startEpoch) || requestSeqRef.current !== seq) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onCloseRef.current();
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          onCloseRef.current();
          onMeetingNotFoundRef.current();
          return;
        }
        setVyError(formatWordReplaceError(outcome));
        return;
      }

      setVyForTo(validated.payload.to);
      setVyAnswer(outcome.value);
      if (outcome.value.state === 'failed') {
        setVyError(t(lookalikeErrorCodeMessageKey(outcome.value.errorCode)));
      }
    } finally {
      if (!revokedScope && !missingMeeting && isSameReadableTenantSessionEpoch(startEpoch)) {
        void qc
          .invalidateQueries({ queryKey: lookalikesStatusQueryKey, exact: true })
          .catch(() => undefined);
      }
      if (scopeRef.current === activeScope && requestSeqRef.current === seq) {
        actingRef.current = false;
        if (mountedRef.current) {
          setVyLoading(false);
        }
      }
    }
  }

  function handleSelectVyCandidate(candidate: MeetingTranscriptWordLookalike) {
    if (actingRef.current || applying || previewing || vyLoading) return;
    // Tapping a Vy look-alike candidate NEVER auto-applies: it populates the preview with every line
    // starting UNTICKED so the recorder explicitly inspects, selects, and confirms before applying.
    idempotencyKeyRef.current = createIdempotencyKey(deviceCrypto);
    setFromInput(candidate.token);
    if (vyForTo.trim().length > 0 && toInput.trim().length === 0) {
      setToInput(vyForTo);
    }
    setPreviewState({
      from: candidate.token,
      matches: Array.isArray(candidate.matches) ? candidate.matches : [],
      capped: candidate.capped === true,
      fromVyCandidate: true,
    });
    setSelectedVersions(new Map());
    setValidationError(null);
    setSubmitError(null);
    setAppliedBanner(null);
  }

  function handleToggleSegment(match: MeetingTranscriptWordMatch) {
    if (actingRef.current || applying || previewing || vyLoading) return;
    setValidationError(null);
    setSubmitError(null);
    setSelectedVersions((prev) => {
      const next = new Map(prev);
      if (next.get(match.segmentId) === match.version) {
        next.delete(match.segmentId);
      } else {
        next.set(match.segmentId, match.version);
      }
      return next;
    });
  }

  const busy = previewing || applying || vyLoading;
  const previewSummary = previewState
    ? summarizeSafeWordMatches(previewState.matches, selectedVersions)
    : null;
  const safePreviewFrom = previewState ? sanitizeHermesDisplayLine(previewState.from) : '';
  const vyBlockedKey = vyStatus && !vyStatus.available ? vyBlockedStatusKey(vyStatus.reason) : null;
  const vyEstimateTokens = vyStatus?.available ? computeVyEstimateTokens(vyStatus.estimate) : null;
  const vyEstimateCost =
    vyEstimateTokens !== null && vyStatus?.available && vyStatus.estimate
      ? formatAskEstimateCost(vyStatus.estimate.cost, locale)
      : null;
  const visibleVySuggestions = useMemo(
    () => selectVisibleVySuggestions(vyAnswer?.suggestions, dismissedTokens),
    [vyAnswer, dismissedTokens],
  );
  const safeTargetWord = sanitizeHermesDisplayLine(toInput.trim() || vyForTo);
  const canAskVy =
    aiEnabled &&
    vyStatus?.available === true &&
    !busy &&
    buildTranscriptWordLookalikesInput({ meetingId, rawFrom: fromInput, rawTo: toInput }).ok;

  return (
    <Modal animationType="slide" visible={isOpen} onRequestClose={handleRequestClose}>
      <View
        style={[
          styles.scrollContainer,
          { backgroundColor: palette.background, paddingTop: 20 },
        ]}
      >
        <ScrollView contentContainerStyle={styles.scrollContent}>
          <View style={styles.row}>
            <Title>{t('meetings.detail.wordReplace.modalTitle')}</Title>
            <LinkButton
              label={t('meetings.detail.wordReplace.close')}
              disabled={busy}
              onPress={handleRequestClose}
            />
          </View>

          <Body tone="muted">{t('meetings.detail.wordReplace.modalSubtitle')}</Body>

          <View style={{ gap: 6 }}>
            <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
              {t('meetings.detail.wordReplace.fromLabel')}
            </Text>
            <TextInput
              accessibilityLabel={t('meetings.detail.wordReplace.fromLabel')}
              value={fromInput}
              onChangeText={(next) => {
                if (actingRef.current || busy) return;
                setFromInput(next);
                setPreviewState(null);
                setSelectedVersions(new Map());
                setValidationError(null);
                setSubmitError(null);
                setAppliedBanner(null);
              }}
              maxLength={TRANSCRIPT_WORD_MAX}
              placeholder={t('meetings.detail.wordReplace.fromPlaceholder')}
              placeholderTextColor={palette.muted}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!busy}
              style={[
                styles.input,
                {
                  borderColor: palette.border,
                  color: palette.text,
                  backgroundColor: palette.surface,
                },
              ]}
            />
          </View>

          <View style={{ gap: 6 }}>
            <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
              {t('meetings.detail.wordReplace.toLabel')}
            </Text>
            <TextInput
              accessibilityLabel={t('meetings.detail.wordReplace.toLabel')}
              value={toInput}
              onChangeText={(next) => {
                if (actingRef.current || busy) return;
                idempotencyKeyRef.current = createIdempotencyKey(deviceCrypto);
                setToInput(next);
                setValidationError(null);
                setSubmitError(null);
              }}
              maxLength={TRANSCRIPT_WORD_MAX}
              placeholder={t('meetings.detail.wordReplace.toPlaceholder')}
              placeholderTextColor={palette.muted}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!busy}
              style={[
                styles.input,
                {
                  borderColor: palette.border,
                  color: palette.text,
                  backgroundColor: palette.surface,
                },
              ]}
            />
          </View>

          <View style={styles.actionsRow}>
            <PrimaryButton
              label={
                previewing
                  ? t('meetings.detail.wordReplace.previewing')
                  : t('meetings.detail.wordReplace.previewButton')
              }
              busy={previewing}
              disabled={busy || fromInput.trim().length === 0}
              onPress={() => void runPreview(fromInput)}
            />
          </View>

          {validationError ? (
            <Banner tone="danger" accessibilityRole="alert" accessibilityLiveRegion="assertive">
              <Body tone="danger">{validationError}</Body>
            </Banner>
          ) : null}

          {submitError ? (
            <Banner tone="danger" accessibilityRole="alert" accessibilityLiveRegion="assertive">
              <Body tone="danger">{submitError}</Body>
            </Banner>
          ) : null}

          {appliedBanner ? (
            <Banner tone="info" accessibilityLiveRegion="polite">
              <Body>{appliedBanner}</Body>
            </Banner>
          ) : null}

          {previewState && previewSummary ? (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface },
              ]}
            >
              {previewState.fromVyCandidate ? (
                <Banner tone="warn">
                  <Body tone="warning">
                    {t('meetings.detail.wordReplace.vyCandidateLoadedNotice', {
                      token: safePreviewFrom,
                    })}
                  </Body>
                </Banner>
              ) : null}

              {previewSummary.totalLines === 0 ? (
                <Body tone="muted">
                  {t('meetings.detail.wordReplace.previewEmpty', { word: safePreviewFrom })}
                </Body>
              ) : (
                <View style={{ gap: 10 }}>
                  <View style={styles.row}>
                    <Body>
                      {t('meetings.detail.wordReplace.previewSummary', {
                        occurrences: String(previewSummary.totalOccurrences),
                        lines: String(previewSummary.totalLines),
                      })}
                    </Body>
                    <Badge
                      label={t('meetings.detail.wordReplace.selectedCount', {
                        selected: String(previewSummary.selectedLines),
                        total: String(previewSummary.totalLines),
                      })}
                      tone="info"
                    />
                  </View>

                  {previewSummary.totalLines > 1 ? (
                    <View style={styles.actionsRow}>
                      <SecondaryButton
                        label={t('meetings.detail.wordReplace.selectAll')}
                        disabled={
                          busy || previewSummary.selectedLines === previewSummary.totalLines
                        }
                        onPress={() => {
                          if (actingRef.current || busy) return;
                          setSelectedVersions(
                            new Map(
                              previewState.matches
                                .filter((m) => segmentById.has(m.segmentId))
                                .map((m) => [m.segmentId, m.version]),
                            ),
                          );
                        }}
                      />
                      <SecondaryButton
                        label={t('meetings.detail.wordReplace.deselectAll')}
                        disabled={busy || previewSummary.selectedLines === 0}
                        onPress={() => {
                          if (actingRef.current || busy) return;
                          setSelectedVersions(new Map());
                        }}
                      />
                    </View>
                  ) : null}

                  <View style={{ gap: 8 }}>
                    {previewState.matches.map((match) => {
                      const seg = segmentById.get(match.segmentId);
                      const hasVisibleLine = seg !== undefined;
                      const timeLabel = formatTranscriptClock(seg?.startSeconds ?? 0) ?? '00:00';
                      const safeOccurrences = normalizeNonNegativeInt(match.occurrences);
                      const safeSpeakerLabel = seg?.speakerLabel
                        ? sanitizeHermesDisplayLine(seg.speakerLabel)
                        : '';
                      const safeSegText = seg ? sanitizeHermesDisplayLine(seg.text) : '';
                      const checked =
                        hasVisibleLine && selectedVersions.get(match.segmentId) === match.version;
                      const rowDisabled = busy || !hasVisibleLine;

                      return (
                        <Pressable
                          key={match.segmentId}
                          accessibilityRole="checkbox"
                          accessibilityLabel={t('meetings.detail.wordReplace.lineToggleA11y', {
                            time: timeLabel,
                            occurrences: String(safeOccurrences),
                          })}
                          accessibilityState={{ checked, disabled: rowDisabled }}
                          disabled={rowDisabled}
                          onPress={() => handleToggleSegment(match)}
                          style={{
                            minHeight: 48,
                            borderRadius: 10,
                            borderWidth: checked ? 2 : 1,
                            borderColor: checked ? palette.primary : palette.border,
                            backgroundColor: palette.background,
                            padding: 12,
                            gap: 4,
                            opacity: rowDisabled ? 0.6 : 1,
                          }}
                        >
                          <View style={styles.row}>
                            <Text
                              style={[
                                styles.meta,
                                {
                                  color: checked ? palette.primary : palette.muted,
                                  fontWeight: '600',
                                },
                              ]}
                            >
                              {`${checked ? '[x]' : '[ ]'} ${t('meetings.detail.wordReplace.lineMeta', {
                                time: timeLabel,
                                occurrences: String(safeOccurrences),
                              })}`}
                            </Text>
                            {safeSpeakerLabel ? (
                              <Text style={[styles.meta, { color: palette.muted }]}>
                                {safeSpeakerLabel}
                              </Text>
                            ) : null}
                          </View>
                          {hasVisibleLine ? (
                            <Text style={[styles.body, { color: palette.text }]}>
                              {safeSegText}
                            </Text>
                          ) : (
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('meetings.detail.wordReplace.lineSyncing')}
                            </Text>
                          )}
                        </Pressable>
                      );
                    })}
                  </View>

                  {previewState.capped ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('meetings.detail.wordReplace.previewCapped', {
                        max: String(TRANSCRIPT_REPLACE_MAX),
                      })}
                    </Text>
                  ) : null}

                  <PrimaryButton
                    label={
                      applying
                        ? t('meetings.detail.wordReplace.applying')
                        : t('meetings.detail.wordReplace.confirmButton', {
                            lines: String(previewSummary.selectedLines),
                            occurrences: String(previewSummary.selectedOccurrences),
                          })
                    }
                    busy={applying}
                    disabled={
                      busy ||
                      previewSummary.selectedLines === 0 ||
                      toInput.trim().length === 0
                    }
                    onPress={() => void handleConfirmReplace()}
                  />
                </View>
              )}
            </View>
          ) : null}

          {!aiEnabled ? (
            <Banner tone="info">
              <Body tone="muted">{t('meetings.detail.wordReplace.aiOffNote')}</Body>
            </Banner>
          ) : vyBlockedKey ? (
            <Banner tone="info">
              <Body tone="muted">{t(vyBlockedKey)}</Body>
            </Banner>
          ) : vyStatus?.available ? (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface },
              ]}
            >
              <View style={styles.row}>
                <SectionHeading>{t('meetings.detail.wordReplace.vyHeading')}</SectionHeading>
                <Badge label={t('meetings.detail.wordReplace.vyBadge')} tone="warn" />
              </View>

              <Body tone="muted">{t('meetings.detail.wordReplace.vyTaintedNotice')}</Body>

              {vyEstimateTokens !== null ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {vyEstimateCost !== null
                    ? t('meetings.detail.wordReplace.vyEstimateCost', {
                        tokens: String(vyEstimateTokens),
                        cost: vyEstimateCost,
                      })
                    : t('meetings.detail.wordReplace.vyEstimateTokens', {
                        tokens: String(vyEstimateTokens),
                      })}
                </Text>
              ) : null}

              <View style={styles.actionsRow}>
                <SecondaryButton
                  label={
                    vyLoading
                      ? t('meetings.detail.wordReplace.vyLoading')
                      : t('meetings.detail.wordReplace.vyButton')
                  }
                  busy={vyLoading}
                  disabled={!canAskVy}
                  onPress={() => void handleAskVyLookalikes()}
                />
              </View>

              {vyLoading ? (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                  <ActivityIndicator accessibilityLabel={t('meetings.detail.wordReplace.vyLoading')} />
                  <Body tone="muted">{t('meetings.detail.wordReplace.vyLoading')}</Body>
                </View>
              ) : null}

              {vyError ? (
                <Banner tone="danger" accessibilityRole="alert" accessibilityLiveRegion="assertive">
                  <Body tone="danger">{vyError}</Body>
                </Banner>
              ) : null}

              {vyAnswer && vyAnswer.state !== 'failed' && visibleVySuggestions.length === 0 ? (
                <Body tone="muted">{t('meetings.detail.wordReplace.vyNone')}</Body>
              ) : null}

              {visibleVySuggestions.length > 0 ? (
                <View style={{ gap: 8 }}>
                  {visibleVySuggestions.map(({ key, displayToken, candidate }) => {
                    const summary = summarizeSafeWordMatches(candidate.matches);
                    return (
                      <View
                        key={key}
                        style={{
                          borderWidth: 1,
                          borderColor: palette.border,
                          borderRadius: 10,
                          padding: 12,
                          gap: 8,
                          backgroundColor: palette.background,
                        }}
                      >
                        <View style={styles.row}>
                          <Text
                            style={[
                              styles.body,
                              { color: palette.text, fontWeight: '600', flex: 1 },
                            ]}
                          >
                            {t('meetings.detail.wordReplace.vyCandidateMeta', {
                              token: displayToken,
                              to: safeTargetWord,
                              lines: String(summary.totalLines),
                              occurrences: String(summary.totalOccurrences),
                            })}
                          </Text>
                          <Badge label={t('meetings.detail.wordReplace.vyBadge')} tone="warn" />
                        </View>
                        <View style={styles.actionsRow}>
                          <SecondaryButton
                            label={t('meetings.detail.wordReplace.vyPreviewCandidate')}
                            accessibilityLabel={t(
                              'meetings.detail.wordReplace.vyPreviewCandidateA11y',
                              { token: displayToken, to: safeTargetWord },
                            )}
                            disabled={busy}
                            onPress={() => handleSelectVyCandidate(candidate)}
                          />
                          <SecondaryButton
                            label={t('meetings.detail.wordReplace.vyDismissCandidate')}
                            accessibilityLabel={t(
                              'meetings.detail.wordReplace.vyDismissCandidateA11y',
                              { token: displayToken },
                            )}
                            disabled={busy}
                            onPress={() => {
                              if (actingRef.current || busy) return;
                              setDismissedTokens((prev) => {
                                const next = new Set(prev);
                                next.add(key);
                                return next;
                              });
                            }}
                          />
                        </View>
                      </View>
                    );
                  })}
                </View>
              ) : null}
            </View>
          ) : null}
        </ScrollView>
      </View>
    </Modal>
  );
}
