// SPDX-License-Identifier: AGPL-3.0-only
// Inline draft transcript line correction modal (issue #9695, Refs #4889, Slice 3p):
// strictly recorder-only, non-viewer, online, draft-stage segments; edits text and/or speaker label
// and sends only changed fields to `meetings.transcript.correct`.
// Hardening (#10424): strict bound-user check, draft wipe on revocation or close, fenced
// save callbacks with caught rejections, a synchronous close guard and read-only quick picks.

import { useEffect, useMemo, useRef, useState } from 'react';
import { Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import { Banner, Body, LinkButton, PrimaryButton, SecondaryButton, Title } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { OrgRole } from '../conversations/model.ts';
import { correctDraftTranscriptSegment, type MeetingActionFailureReason } from './actions.ts';
import {
  buildTranscriptCorrectPayload,
  canCorrectDraftTranscriptSegment,
  formatTranscriptClock,
  safeMeetingErrorKey,
  SPEAKER_QUICK_PICKS_MAX,
  TRANSCRIPT_SPEAKER_MAX,
  TRANSCRIPT_TEXT_MAX,
  type MeetingTranscriptSegment,
  type TranscriptCorrectValidationError,
} from './model.ts';

export interface MeetingTranscriptEditModalProps {
  visible: boolean;
  meetingId: string;
  segment: MeetingTranscriptSegment | null;
  existingLabels: readonly string[];
  transcriptStage: string | null | undefined;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  isRecorder: boolean;
  isReadOnly: boolean;
  onClose: () => void;
  onCorrected: (result: {
    segmentId: string;
    startSeconds: number;
    text?: string;
    speakerLabel?: string;
  }) => Promise<void> | void;
  onSegmentGone: () => Promise<void> | void;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

function lineValidationMessage(reason: TranscriptCorrectValidationError): string {
  switch (reason) {
    case 'text-empty':
      return t('meetings.detail.transcriptEdit.validation.textEmpty');
    case 'text-too-long':
      return t('meetings.detail.transcriptEdit.validation.textTooLong', {
        max: String(TRANSCRIPT_TEXT_MAX),
      });
    case 'speaker-empty':
      return t('meetings.detail.transcriptEdit.validation.speakerEmpty');
    case 'speaker-too-long':
      return t('meetings.detail.transcriptEdit.validation.speakerTooLong', {
        max: String(TRANSCRIPT_SPEAKER_MAX),
      });
    case 'unchanged':
      return t('meetings.detail.transcriptEdit.validation.unchanged');
    case 'invalid-segment':
      return t('meetings.detail.error.invalidInput');
  }
}

/** A session with no bound user, or bound to another user, never counts as this user's tenant. */
export function isStrictBoundUser(userId: string | null, bound: string | null): boolean {
  return userId !== null && bound !== null && bound === userId;
}

function formatLineCorrectionError(outcome: {
  reason: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
}): string {
  if (outcome.reason === 'speaker-personal-data') {
    return t('meetings.detail.transcriptEdit.error.personalData');
  }
  if (outcome.reason === 'speaker-redaction-forged') {
    return t('meetings.detail.transcriptEdit.error.redactionForged');
  }
  if (outcome.reason === 'rate-limited' && outcome.retryAfterSeconds) {
    return t('meetings.detail.error.rateLimitedWait', {
      seconds: String(outcome.retryAfterSeconds),
    });
  }
  return t(safeMeetingErrorKey(outcome.reason));
}

export function MeetingTranscriptEditModal(props: MeetingTranscriptEditModalProps) {
  const {
    visible,
    meetingId,
    segment,
    existingLabels,
    transcriptStage,
    serverUrl,
    orgSlug,
    userId,
    role,
    isRecorder,
    isReadOnly,
    onClose,
    onCorrected,
    onSegmentGone,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;

  const [draftText, setDraftText] = useState('');
  const [draftSpeakerLabel, setDraftSpeakerLabel] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const scopeRef = useRef(currentScope);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actingRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
  }, [currentScope]);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const segmentId = segment?.id ?? null;
  const segmentText = segment?.text ?? '';
  const segmentSpeaker = segment?.speakerLabel ?? '';

  const hasSegment = segment !== null;

  useEffect(() => {
    actingRef.current = false;
    requestSeqRef.current += 1;
    // A closed modal or a missing segment keeps no draft transcript text in state.
    if (!visible || !hasSegment) {
      setDraftText('');
      setDraftSpeakerLabel('');
    } else {
      setDraftText(segmentText);
      setDraftSpeakerLabel(segmentSpeaker);
    }
    setSubmitting(false);
    setValidationError(null);
    setSubmitError(null);
  }, [visible, hasSegment, segmentId, segmentText, segmentSpeaker, currentScope, isReadOnly]);

  useEffect(() => {
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const stillValid =
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        isStrictBoundUser(userId, bound);
      if (!stillValid && mountedRef.current) {
        actingRef.current = false;
        requestSeqRef.current += 1;
        setDraftText('');
        setDraftSpeakerLabel('');
        setSubmitting(false);
        setValidationError(null);
        setSubmitError(null);
        onCloseRef.current();
      }
    });
  }, [serverUrl, orgSlug, userId]);

  const isOpen =
    visible &&
    segment !== null &&
    canCorrectDraftTranscriptSegment({
      role,
      isRecorder,
      transcriptStage,
      segmentStage: segment.stage,
      isReadOnly,
    });

  const quickPickLabels = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const label of existingLabels) {
      if (out.length >= SPEAKER_QUICK_PICKS_MAX) break;
      const trimmed = label.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
    return out;
  }, [existingLabels]);

  function isSameActiveTenant(): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      cur.status === 'active' &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isStrictBoundUser(userId, bound)
    );
  }

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    const cur = session.state();
    return (
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      !cur.readOnly &&
      isSameActiveTenant()
    );
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      isSameTenantSessionEpoch(startEpoch)
    );
  }

  function isCurrentRequest(activeScope: string, startEpoch: number, seq: number): boolean {
    return isSameTenantEpoch(activeScope, startEpoch) && requestSeqRef.current === seq;
  }

  function handleRequestClose() {
    // The ref is set in the same tick as Save, unlike the `submitting` state.
    if (actingRef.current) return;
    requestSeqRef.current += 1;
    setDraftText('');
    setDraftSpeakerLabel('');
    setValidationError(null);
    setSubmitError(null);
    onCloseRef.current();
  }

  async function handleSave() {
    if (
      !mountedRef.current ||
      actingRef.current ||
      !segment ||
      // Same active tenant, strictly bound user and not read-only before any write.
      !isSameTenantSessionEpoch(meetingsCache.epoch()) ||
      !canCorrectDraftTranscriptSegment({
        role,
        isRecorder,
        transcriptStage,
        segmentStage: segment.stage,
        isReadOnly,
      })
    ) {
      return;
    }

    const built = buildTranscriptCorrectPayload({
      segmentId: segment.id,
      originalText: segment.text,
      originalSpeakerLabel: segment.speakerLabel,
      rawText: draftText,
      rawSpeakerLabel: draftSpeakerLabel,
    });
    if (!built.ok) {
      setValidationError(lineValidationMessage(built.reason));
      setSubmitError(null);
      return;
    }

    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    const seq = ++requestSeqRef.current;
    actingRef.current = true;
    setSubmitting(true);
    setValidationError(null);
    setSubmitError(null);

    try {
      const outcome = await correctDraftTranscriptSegment(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          segmentId: segment.id,
          originalText: segment.text,
          originalSpeakerLabel: segment.speakerLabel,
          rawText: draftText,
          rawSpeakerLabel: draftSpeakerLabel,
          role,
          isRecorder,
          transcriptStage,
          segmentStage: segment.stage,
        },
      );

      if (!isCurrentRequest(activeScope, startEpoch, seq)) return;

      if (!outcome.ok) {
        if (outcome.reason === 'transcript-segment-not-found') {
          void Promise.resolve()
            .then(() => onSegmentGone())
            .catch(() => undefined);
        }
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onCloseRef.current();
          onScopeRevoked();
          return;
        }
        if (outcome.reason === 'not-found') {
          onCloseRef.current();
          onMeetingNotFound();
          return;
        }
        setSubmitError(formatLineCorrectionError(outcome));
        return;
      }

      await onCorrected({
        segmentId: segment.id,
        startSeconds: segment.startSeconds,
        ...(built.payload.text !== undefined ? { text: built.payload.text } : {}),
        ...(built.payload.speakerLabel !== undefined
          ? { speakerLabel: built.payload.speakerLabel }
          : {}),
      });
      if (isCurrentRequest(activeScope, startEpoch, seq)) {
        setDraftText('');
        setDraftSpeakerLabel('');
        setValidationError(null);
        setSubmitError(null);
        onCloseRef.current();
      }
    } catch {
      // An unexpected throw from the action or the parent's refresh never escapes as an
      // unhandled rejection; the still-current request shows an inline error instead.
      if (isCurrentRequest(activeScope, startEpoch, seq)) {
        setSubmitError(t('meetings.detail.transcriptEdit.error.unexpected'));
      }
    } finally {
      if (scopeRef.current === activeScope && requestSeqRef.current === seq) {
        actingRef.current = false;
        if (mountedRef.current) {
          setSubmitting(false);
        }
      }
    }
  }

  const timeLabel = segment ? (formatTranscriptClock(segment.startSeconds) ?? '00:00') : '00:00';
  const trimmedSpeaker = draftSpeakerLabel.trim();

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
            <Title>{t('meetings.detail.transcriptEdit.modalTitle')}</Title>
            <LinkButton
              label={t('meetings.detail.transcriptEdit.cancel')}
              disabled={submitting}
              onPress={handleRequestClose}
            />
          </View>

          <Body tone="muted">
            {t('meetings.detail.transcriptEdit.modalSubtitle', { time: timeLabel })}
          </Body>

          <View style={{ gap: 6 }}>
            <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
              {t('meetings.detail.transcriptEdit.speakerLabel')}
            </Text>
            <TextInput
              accessibilityLabel={t('meetings.detail.transcriptEdit.speakerLabel')}
              value={draftSpeakerLabel}
              onChangeText={(next) => {
                setDraftSpeakerLabel(next);
                if (validationError) setValidationError(null);
                if (submitError) setSubmitError(null);
              }}
              maxLength={TRANSCRIPT_SPEAKER_MAX}
              placeholder={t('meetings.detail.transcriptEdit.speakerPlaceholder')}
              placeholderTextColor={palette.muted}
              editable={!submitting && !isReadOnly}
              style={[
                styles.input,
                {
                  borderColor: palette.border,
                  color: palette.text,
                  backgroundColor: palette.surface,
                },
              ]}
            />
            {quickPickLabels.length > 1 ? (
              <View style={{ gap: 6, marginTop: 2 }}>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('meetings.detail.transcriptEdit.speakerQuickPicks')}
                </Text>
                <View style={styles.actionsRow}>
                  {quickPickLabels.map((label) => {
                    const selected = trimmedSpeaker === label;
                    return (
                      <Pressable
                        key={label}
                        accessibilityRole="button"
                        accessibilityLabel={label}
                        accessibilityState={{ selected, disabled: submitting || isReadOnly }}
                        disabled={submitting || isReadOnly}
                        onPress={() => {
                          setDraftSpeakerLabel(label);
                          if (validationError) setValidationError(null);
                          if (submitError) setSubmitError(null);
                        }}
                        style={{
                          minHeight: 48,
                          minWidth: 48,
                          borderRadius: 10,
                          borderWidth: 1,
                          borderColor: selected ? palette.primary : palette.border,
                          backgroundColor: selected ? palette.primary : palette.surface,
                          paddingHorizontal: 12,
                          paddingVertical: 8,
                          alignItems: 'center',
                          justifyContent: 'center',
                          opacity: submitting || isReadOnly ? 0.55 : 1,
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 14,
                            fontWeight: '600',
                            color: selected ? palette.primaryText : palette.text,
                          }}
                        >
                          {label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}
          </View>

          <View style={{ gap: 6 }}>
            <View style={styles.row}>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('meetings.detail.transcriptEdit.textLabel')}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('meetings.detail.transcriptEdit.charCount', {
                  count: String(draftText.trim().length),
                  max: String(TRANSCRIPT_TEXT_MAX),
                })}
              </Text>
            </View>
            <TextInput
              accessibilityLabel={t('meetings.detail.transcriptEdit.textLabel')}
              value={draftText}
              onChangeText={(next) => {
                setDraftText(next);
                if (validationError) setValidationError(null);
                if (submitError) setSubmitError(null);
              }}
              multiline
              textAlignVertical="top"
              maxLength={TRANSCRIPT_TEXT_MAX}
              placeholder={t('meetings.detail.transcriptEdit.textPlaceholder')}
              placeholderTextColor={palette.muted}
              editable={!submitting && !isReadOnly}
              style={[
                styles.input,
                {
                  minHeight: 120,
                  paddingTop: 12,
                  paddingBottom: 12,
                  borderColor: palette.border,
                  color: palette.text,
                  backgroundColor: palette.surface,
                },
              ]}
            />
          </View>

          {validationError ? (
            <Banner tone="danger">
              <Body tone="danger">{validationError}</Body>
            </Banner>
          ) : null}

          {submitError ? (
            <Banner tone="danger">
              <Body tone="danger">{submitError}</Body>
            </Banner>
          ) : null}

          <View style={styles.actionsRow}>
            <PrimaryButton
              label={
                submitting
                  ? t('meetings.detail.transcriptEdit.saving')
                  : t('meetings.detail.transcriptEdit.saveButton')
              }
              busy={submitting}
              disabled={submitting || isReadOnly}
              onPress={() => void handleSave()}
            />
            <SecondaryButton
              label={t('meetings.detail.transcriptEdit.cancel')}
              disabled={submitting}
              onPress={handleRequestClose}
            />
          </View>
        </ScrollView>
      </View>
    </Modal>
  );
}
