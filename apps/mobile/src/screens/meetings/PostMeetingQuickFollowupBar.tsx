// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Post-Meeting Quick Follow-up bar mounted on MeetingDetailScreen (summary tab) (issue #12446):
// 1-tap Share / Copy of concise ADR-0047 published-only follow-up recap + 1-tap Jump to Pending Approvals.
// Works 100% offline and with AI OFF; strict multi-tenant, auto-lock, and epoch fencing.

import { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import type { SharePort } from '../../platform/share.ts';
import { meetingsCache, session } from '../../runtime.ts';
import { Badge, Banner, Body, SectionHeading } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import { preBriefText } from './i18n-pre-brief-followup.ts';
import type { MeetingResults } from './model.ts';
import {
  buildPostMeetingQuickFollowup,
  canShowApprovalsJump,
} from './pre-brief-followup-model.ts';

export interface PostMeetingQuickFollowupBarProps {
  meetingId: string;
  meetingTitle: string;
  heldAtLabel: string | null;
  results: MeetingResults | null | undefined;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  isReadOnly: boolean;
  accessRevoked: boolean;
  sharePort: SharePort;
  onOpenApprovals?: () => void;
}

function readCacheEpoch(): number {
  return typeof meetingsCache?.epoch === 'function' ? meetingsCache.epoch() : 0;
}

function isSessionActiveForScope(input: {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
}): boolean {
  if (!input.serverUrl || !input.orgSlug || !input.userId || !input.userId.trim()) {
    return false;
  }
  if (typeof session?.state !== 'function' || typeof session?.boundUserId !== 'function') {
    return false;
  }
  const st = session.state();
  const bound = session.boundUserId();
  return (
    st.status === 'active' &&
    st.serverUrl === input.serverUrl &&
    st.orgSlug === input.orgSlug &&
    typeof bound === 'string' &&
    bound.trim() === input.userId.trim()
  );
}

export function PostMeetingQuickFollowupBar(props: PostMeetingQuickFollowupBarProps) {
  const {
    meetingId,
    meetingTitle,
    heldAtLabel,
    results,
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    isReadOnly,
    accessRevoked,
    sharePort,
    onOpenApprovals,
  } = props;
  const palette = usePalette();

  const scopeKey = `${serverUrl}\0${orgSlug}\0${userId ?? ''}\0${meetingId.trim().toLowerCase()}`;
  const [busyMode, setBusyMode] = useState<'share' | 'copy' | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);

  const mountedRef = useRef(true);
  const scopeRef = useRef(scopeKey);
  scopeRef.current = scopeKey;
  const accessRevokedRef = useRef(accessRevoked);
  accessRevokedRef.current = accessRevoked;
  const busyRef = useRef(false);
  const approvalsTapLockedRef = useRef(false);
  const approvalsUnlockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const actionSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      busyRef.current = false;
      approvalsTapLockedRef.current = false;
      if (approvalsUnlockTimerRef.current !== null) {
        clearTimeout(approvalsUnlockTimerRef.current);
        approvalsUnlockTimerRef.current = null;
      }
      actionSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    actionSeqRef.current += 1;
    busyRef.current = false;
    approvalsTapLockedRef.current = false;
    if (approvalsUnlockTimerRef.current !== null) {
      clearTimeout(approvalsUnlockTimerRef.current);
      approvalsUnlockTimerRef.current = null;
    }
    setBusyMode(null);
    setFeedback(null);
  }, [scopeKey, accessRevoked]);

  useEffect(() => {
    if (typeof session?.subscribe !== 'function') return undefined;
    let observedEpoch = readCacheEpoch();
    return session.subscribe(() => {
      const nextEpoch = readCacheEpoch();
      const epochChanged = nextEpoch !== observedEpoch;
      observedEpoch = nextEpoch;
      const stillBound = !epochChanged && isSessionActiveForScope({ serverUrl, orgSlug, userId });
      if (!stillBound) {
        actionSeqRef.current += 1;
        busyRef.current = false;
        approvalsTapLockedRef.current = false;
        if (mountedRef.current) {
          setBusyMode(null);
          setFeedback(null);
        }
      }
    });
  }, [serverUrl, orgSlug, userId]);

  const gate = useMemo(
    () =>
      buildPostMeetingQuickFollowup({
        title: meetingTitle,
        heldAtLabel,
        results,
        locale,
      }),
    [meetingTitle, heldAtLabel, results, locale],
  );

  if (accessRevoked) return null;

  const hasPublishedShell = Boolean(results?.published);
  const showApprovalsButton = canShowApprovalsJump(role) && typeof onOpenApprovals === 'function';

  // Hide completely when neither published minutes nor an unpublished draft exists.
  if (gate.status === 'empty' && !hasPublishedShell) {
    return null;
  }

  const canShareOrCopy = gate.status === 'ready' && busyMode === null;

  function isStillValidCallback(activeScope: string, startEpoch: number, seq: number): boolean {
    return (
      mountedRef.current &&
      !accessRevokedRef.current &&
      scopeRef.current === activeScope &&
      actionSeqRef.current === seq &&
      readCacheEpoch() === startEpoch &&
      isSessionActiveForScope({ serverUrl, orgSlug, userId })
    );
  }

  async function handleShare() {
    if (gate.status !== 'ready' || busyRef.current || accessRevokedRef.current) return;
    const startEpoch = readCacheEpoch();
    const activeScope = scopeRef.current;
    if (!isSessionActiveForScope({ serverUrl, orgSlug, userId })) return;

    const seq = ++actionSeqRef.current;
    busyRef.current = true;
    setBusyMode('share');
    setFeedback(null);

    try {
      const outcome = await sharePort.shareText({
        title: gate.shareTitle,
        message: gate.text,
      });
      if (!isStillValidCallback(activeScope, startEpoch, seq)) return;
      if (outcome === 'unavailable') {
        setFeedback({ tone: 'danger', text: preBriefText(locale, 'followupShareFailed') });
      } else if (outcome === 'shared') {
        setFeedback({ tone: 'info', text: preBriefText(locale, 'followupShared') });
      }
    } catch {
      if (!isStillValidCallback(activeScope, startEpoch, seq)) return;
      setFeedback({ tone: 'danger', text: preBriefText(locale, 'followupShareFailed') });
    } finally {
      if (actionSeqRef.current === seq) {
        busyRef.current = false;
        if (mountedRef.current) {
          setBusyMode(null);
        }
      }
    }
  }

  async function handleCopy() {
    if (gate.status !== 'ready' || busyRef.current || accessRevokedRef.current) return;
    const startEpoch = readCacheEpoch();
    const activeScope = scopeRef.current;
    if (!isSessionActiveForScope({ serverUrl, orgSlug, userId })) return;

    const seq = ++actionSeqRef.current;
    busyRef.current = true;
    setBusyMode('copy');
    setFeedback(null);

    try {
      const copied = await sharePort.copyText(gate.text);
      if (!isStillValidCallback(activeScope, startEpoch, seq)) return;
      setFeedback(
        copied
          ? { tone: 'info', text: preBriefText(locale, 'followupCopied') }
          : { tone: 'danger', text: preBriefText(locale, 'followupCopyFailed') },
      );
    } catch {
      if (!isStillValidCallback(activeScope, startEpoch, seq)) return;
      setFeedback({ tone: 'danger', text: preBriefText(locale, 'followupCopyFailed') });
    } finally {
      if (actionSeqRef.current === seq) {
        busyRef.current = false;
        if (mountedRef.current) {
          setBusyMode(null);
        }
      }
    }
  }

  function handleOpenApprovals() {
    if (!showApprovalsButton || !onOpenApprovals || approvalsTapLockedRef.current) return;
    if (!isSessionActiveForScope({ serverUrl, orgSlug, userId })) return;
    approvalsTapLockedRef.current = true;
    try {
      onOpenApprovals();
    } finally {
      if (approvalsUnlockTimerRef.current !== null) {
        clearTimeout(approvalsUnlockTimerRef.current);
      }
      approvalsUnlockTimerRef.current = setTimeout(() => {
        approvalsUnlockTimerRef.current = null;
        approvalsTapLockedRef.current = false;
      }, 500);
    }
  }

  return (
    <View
      testID="post-meeting-quick-followup-bar"
      style={[
        styles.card,
        {
          borderColor: palette.border,
          backgroundColor: palette.surface,
          gap: 10,
        },
      ]}
    >
      <View style={styles.row}>
        <SectionHeading>{preBriefText(locale, 'followupBarHeading')}</SectionHeading>
        <View style={styles.actionsRow}>
          {gate.status === 'ready' ? (
            <Badge label={preBriefText(locale, 'followupPublishedBadge')} tone="success" />
          ) : null}
          {isReadOnly ? (
            <Badge label={preBriefText(locale, 'followupOfflineBadge')} tone="warn" />
          ) : null}
        </View>
      </View>

      {gate.status === 'unpublished-draft' ? (
        <Banner tone="warn">
          <Text style={[styles.body, { color: palette.warning, fontWeight: '700' }]}>
            {preBriefText(locale, 'followupDraftGatedTitle')}
          </Text>
          <Body tone="warning">{preBriefText(locale, 'followupDraftGatedBody')}</Body>
        </Banner>
      ) : gate.status === 'empty' ? (
        <Body tone="muted">{preBriefText(locale, 'followupEmptyPublished')}</Body>
      ) : gate.publishedTainted ? (
        <Banner tone="warn">
          <Body tone="warning">{preBriefText(locale, 'followupTaintedNotice')}</Body>
        </Banner>
      ) : null}

      <View style={styles.actionsRow}>
        <Pressable
          testID="followup-share-button"
          accessibilityRole="button"
          accessibilityLabel={preBriefText(locale, 'followupShareA11y')}
          accessibilityState={{ disabled: !canShareOrCopy, busy: busyMode === 'share' }}
          disabled={!canShareOrCopy}
          onPress={() => void handleShare()}
          style={{
            minHeight: 48,
            minWidth: 48,
            borderRadius: 10,
            backgroundColor: palette.primary,
            paddingHorizontal: 16,
            alignItems: 'center',
            justifyContent: 'center',
            opacity: !canShareOrCopy ? 0.55 : 1,
          }}
        >
          <Text style={[styles.buttonText, { color: palette.primaryText }]}>
            {preBriefText(locale, 'followupShare')}
          </Text>
        </Pressable>

        <Pressable
          testID="followup-copy-button"
          accessibilityRole="button"
          accessibilityLabel={preBriefText(locale, 'followupCopyA11y')}
          accessibilityState={{ disabled: !canShareOrCopy, busy: busyMode === 'copy' }}
          disabled={!canShareOrCopy}
          onPress={() => void handleCopy()}
          style={{
            minHeight: 48,
            minWidth: 48,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: palette.border,
            backgroundColor: palette.background,
            paddingHorizontal: 16,
            alignItems: 'center',
            justifyContent: 'center',
            opacity: !canShareOrCopy ? 0.55 : 1,
          }}
        >
          <Text style={[styles.buttonText, { color: palette.text }]}>
            {preBriefText(locale, 'followupCopy')}
          </Text>
        </Pressable>

        {showApprovalsButton ? (
          <Pressable
            testID="followup-approvals-button"
            accessibilityRole="button"
            accessibilityLabel={preBriefText(locale, 'followupOpenApprovalsA11y')}
            accessibilityState={{ disabled: false }}
            onPress={handleOpenApprovals}
            style={{
              minHeight: 48,
              minWidth: 48,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: palette.primary,
              backgroundColor: palette.background,
              paddingHorizontal: 16,
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Text style={[styles.buttonText, { color: palette.primary }]}>
              {preBriefText(locale, 'followupOpenApprovals')}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {feedback ? (
        <View
          accessibilityLiveRegion={feedback.tone === 'danger' ? 'assertive' : 'polite'}
          {...(feedback.tone === 'danger' ? { accessibilityRole: 'alert' as const } : {})}
        >
          <Banner tone={feedback.tone}>
            <Body tone={feedback.tone === 'danger' ? 'danger' : 'normal'}>{feedback.text}</Body>
          </Banner>
        </View>
      ) : null}
    </View>
  );
}
