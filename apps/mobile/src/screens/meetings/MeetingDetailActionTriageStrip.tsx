// SPDX-License-Identifier: AGPL-3.0-only
// Action Triage Progress, Filter Chips & Published-Only Quick Share Strip for Mobile MeetingDetailScreen Summary tab (#12687, Initiative 4G-3).
// Zero extra RPCs, 100% offline/AI-off compatible, Hermes-safe, fenced by serverUrl+orgSlug+userId+meetingId, meetingsCache.epoch(), and session.subscribe.

import { useEffect, useMemo, useRef, useState } from 'react';
import { Clipboard, Pressable, Share, Text, View } from 'react-native';
import { createSharePort, type SharePort } from '../../platform/share.ts';
import { meetingsCache, session } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  ACTION_TRIAGE_FILTERS,
  buildDetailBridgeTriageScope,
  buildQuickSharePreset,
  getDetailBridgeTriageCopy,
  isDetailBridgeTriageSessionValid,
  isStrictBridgeTriageUserMatch,
  QUICK_SHARE_PRESETS,
  summarizeActionTriage,
  type ActionTriageFilter,
  type QuickSharePreset,
} from './detail-bridge-triage-model.ts';
import type { MeetingActionItem, MeetingResults } from './model.ts';

export interface MeetingDetailActionTriageStripProps {
  meetingId: string;
  meetingTitle: string | null | undefined;
  heldAtLabel: string | null;
  results: MeetingResults | null | undefined;
  actionItems: readonly MeetingActionItem[];
  activeFilter: ActionTriageFilter;
  onSelectFilter: (filter: ActionTriageFilter) => void;
  decisionsCount?: number;
  onJumpDecisions?: () => void;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  isReadOnly: boolean;
  resultsRestricted: boolean;
  accessRevoked: boolean;
  sharePort?: SharePort;
}

const ALERT_A11Y = {
  accessibilityRole: 'alert',
  accessibilityLiveRegion: 'assertive',
} as const;

function readCacheEpoch(): number {
  return typeof meetingsCache?.epoch === 'function' ? meetingsCache.epoch() : 0;
}

export function MeetingDetailActionTriageStrip(props: MeetingDetailActionTriageStripProps) {
  const {
    meetingId,
    meetingTitle,
    heldAtLabel,
    results,
    actionItems,
    activeFilter,
    onSelectFilter,
    decisionsCount = 0,
    onJumpDecisions,
    serverUrl,
    orgSlug,
    userId,
    locale,
    resultsRestricted,
    accessRevoked,
    sharePort,
  } = props;

  const palette = usePalette();
  const copy = getDetailBridgeTriageCopy(locale);

  const activeSharePort = useMemo<SharePort>(
    () =>
      sharePort ??
      createSharePort({
        setClipboardString: (text) => Clipboard.setString(text),
        openShareSheet: (content) => Share.share(content),
        dismissedAction: Share.dismissedAction,
      }),
    [sharePort],
  );

  const currentScope = buildDetailBridgeTriageScope(serverUrl, orgSlug, userId, meetingId);
  const mountedRef = useRef(true);
  const scopeRef = useRef(currentScope);
  const accessRevokedRef = useRef(accessRevoked);
  const resultsRestrictedRef = useRef(resultsRestricted);
  const busyRef = useRef(false);
  const actionSeqRef = useRef(0);

  scopeRef.current = currentScope;
  accessRevokedRef.current = accessRevoked;
  resultsRestrictedRef.current = resultsRestricted;

  const [selectedPreset, setSelectedPreset] = useState<QuickSharePreset>('summary_actions');
  const [busyMode, setBusyMode] = useState<'share' | 'copy' | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);

  function resetStripState() {
    actionSeqRef.current += 1;
    busyRef.current = false;
    if (!mountedRef.current) return;
    setSelectedPreset('summary_actions');
    setBusyMode(null);
    setFeedback(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      busyRef.current = false;
      actionSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    resetStripState();
  }, [currentScope, accessRevoked, resultsRestricted]);

  useEffect(() => {
    if (typeof session?.subscribe !== 'function') return undefined;
    let observedEpoch = readCacheEpoch();
    return session.subscribe(() => {
      const nextEpoch = readCacheEpoch();
      const epochChanged = nextEpoch !== observedEpoch;
      observedEpoch = nextEpoch;
      const curState = session.state();
      const scopeMismatch =
        curState.status !== 'active' ||
        curState.serverUrl !== serverUrl ||
        curState.orgSlug !== orgSlug ||
        !isStrictBridgeTriageUserMatch(session.boundUserId(), userId);

      if (epochChanged || scopeMismatch) {
        resetStripState();
      }
    });
  }, [serverUrl, orgSlug, userId]);

  const triage = useMemo(() => summarizeActionTriage(actionItems), [actionItems]);

  const quickShare = useMemo(
    () =>
      buildQuickSharePreset({
        preset: selectedPreset,
        meetingTitle,
        heldAtLabel,
        results,
        resultsRestricted,
        accessRevoked,
        locale,
      }),
    [selectedPreset, meetingTitle, heldAtLabel, results, resultsRestricted, accessRevoked, locale],
  );

  if (accessRevoked || resultsRestricted) {
    return null;
  }

  if (triage.total === 0 && !results) {
    return null;
  }

  function isSessionAlive(activeScope: string, startEpoch: number, seq: number): boolean {
    if (
      !mountedRef.current ||
      accessRevokedRef.current ||
      resultsRestrictedRef.current ||
      actionSeqRef.current !== seq
    ) {
      return false;
    }
    if (typeof session?.state !== 'function' || typeof session?.boundUserId !== 'function') {
      return false;
    }
    const cur = session.state();
    return isDetailBridgeTriageSessionValid({
      activeScope,
      currentScope: scopeRef.current,
      startEpoch,
      currentEpoch: readCacheEpoch(),
      sessionStatus: cur.status,
      sessionReadOnly: cur.status === 'active' ? cur.readOnly : undefined,
      sessionServerUrl: cur.status === 'active' ? cur.serverUrl : null,
      sessionOrgSlug: cur.status === 'active' ? cur.orgSlug : null,
      boundUserId: session.boundUserId(),
      serverUrl,
      orgSlug,
      userId,
      allowReadOnly: true,
    });
  }

  function handleSelectPreset(next: QuickSharePreset) {
    if (next !== selectedPreset) {
      setSelectedPreset(next);
      setFeedback(null);
    }
  }

  async function handleShare() {
    if (!quickShare.ok || busyRef.current || accessRevokedRef.current || resultsRestrictedRef.current) {
      return;
    }
    const startEpoch = readCacheEpoch();
    const activeScope = scopeRef.current;
    const seq = ++actionSeqRef.current;
    if (!isSessionAlive(activeScope, startEpoch, seq)) return;

    busyRef.current = true;
    setBusyMode('share');
    setFeedback(null);
    try {
      const outcome = await activeSharePort.shareText({
        title: quickShare.title,
        message: quickShare.text,
      });
      if (!isSessionAlive(activeScope, startEpoch, seq)) return;
      if (outcome === 'shared') {
        setFeedback({ tone: 'info', text: copy.quickShareShared });
      } else if (outcome === 'dismissed') {
        setFeedback({ tone: 'info', text: copy.quickShareDismissed });
      } else {
        setFeedback({ tone: 'danger', text: copy.quickShareShareFailed });
      }
    } catch {
      if (!isSessionAlive(activeScope, startEpoch, seq)) return;
      setFeedback({ tone: 'danger', text: copy.quickShareShareFailed });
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
    if (!quickShare.ok || busyRef.current || accessRevokedRef.current || resultsRestrictedRef.current) {
      return;
    }
    const startEpoch = readCacheEpoch();
    const activeScope = scopeRef.current;
    const seq = ++actionSeqRef.current;
    if (!isSessionAlive(activeScope, startEpoch, seq)) return;

    busyRef.current = true;
    setBusyMode('copy');
    setFeedback(null);
    try {
      const ok = await activeSharePort.copyText(quickShare.text);
      if (!isSessionAlive(activeScope, startEpoch, seq)) return;
      setFeedback(
        ok
          ? { tone: 'info', text: copy.quickShareCopied }
          : { tone: 'danger', text: copy.quickShareCopyFailed },
      );
    } catch {
      if (!isSessionAlive(activeScope, startEpoch, seq)) return;
      setFeedback({ tone: 'danger', text: copy.quickShareCopyFailed });
    } finally {
      if (actionSeqRef.current === seq) {
        busyRef.current = false;
        if (mountedRef.current) {
          setBusyMode(null);
        }
      }
    }
  }

  const presetLabel = copy.quickSharePresetLabels[selectedPreset];
  const canJumpDecisions = decisionsCount > 0 && typeof onJumpDecisions === 'function';
  const allActiveDone =
    triage.active > 0
      ? triage.accepted === triage.active
      : triage.dismissed > 0 && triage.dismissed === triage.total;

  return (
    <View
      testID="meeting-detail-action-triage-strip"
      style={[
        styles.card,
        {
          borderColor: palette.border,
          backgroundColor: palette.surface,
          gap: 12,
        },
      ]}
    >
      {triage.total > 0 ? (
        <View style={{ gap: 10 }}>
          <View style={styles.row}>
            <SectionHeading>{copy.triageHeading}</SectionHeading>
            <View style={styles.actionsRow}>
              <Badge
                label={copy.triageProgressBadge(triage.accepted, triage.active)}
                tone={allActiveDone ? 'success' : 'info'}
              />
              {canJumpDecisions ? (
                <Pressable
                  testID="action-triage-decisions-jump"
                  accessibilityRole="button"
                  accessibilityLabel={copy.triageDecisionsJumpA11y(decisionsCount)}
                  onPress={onJumpDecisions}
                  style={{
                    minHeight: 44,
                    minWidth: 44,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: palette.border,
                    backgroundColor: palette.background,
                    paddingHorizontal: 12,
                    paddingVertical: 6,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Text style={{ fontSize: 13, fontWeight: '600', color: palette.primary }}>
                    {copy.triageDecisionsJump(decisionsCount)}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>

          <View
            testID="action-triage-progress-bar"
            accessibilityRole="progressbar"
            accessibilityLabel={copy.triageProgressA11y(triage.accepted, triage.active)}
            accessibilityValue={{ min: 0, max: triage.active, now: triage.accepted }}
            style={{
              height: 8,
              borderRadius: 999,
              backgroundColor: palette.badgeBg,
              overflow: 'hidden',
            }}
          >
            <View
              style={{
                height: '100%',
                width: `${triage.progressPercent}%`,
                backgroundColor: allActiveDone ? palette.success : palette.primary,
                borderRadius: 999,
              }}
            />
          </View>

          <Body tone="muted">
            {copy.triageMetricsLine(triage.open, triage.clean, triage.attention)}
          </Body>

          <View style={styles.actionsRow}>
            {ACTION_TRIAGE_FILTERS.map((filterKey) => {
              const selected = activeFilter === filterKey;
              const chipLabel = copy.triageFilterChipLabel(filterKey, triage.counts[filterKey]);
              return (
                <Pressable
                  key={filterKey}
                  testID={`action-triage-filter-${filterKey}`}
                  accessibilityRole="button"
                  accessibilityLabel={chipLabel}
                  accessibilityState={{ selected }}
                  onPress={() => onSelectFilter(filterKey)}
                  style={{
                    minHeight: 44,
                    minWidth: 44,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: selected ? palette.primary : palette.border,
                    backgroundColor: selected ? palette.primary : palette.background,
                    paddingHorizontal: 14,
                    paddingVertical: 8,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Text
                    style={{
                      fontSize: 14,
                      fontWeight: '600',
                      color: selected ? palette.primaryText : palette.text,
                    }}
                  >
                    {chipLabel}
                  </Text>
                </Pressable>
              );
            })}

            {activeFilter !== 'all' ? (
              <Pressable
                testID="action-triage-filter-reset"
                accessibilityRole="button"
                accessibilityLabel={copy.triageResetFilterA11y}
                onPress={() => onSelectFilter('all')}
                style={{
                  minHeight: 44,
                  minWidth: 44,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: palette.border,
                  backgroundColor: palette.surface,
                  paddingHorizontal: 14,
                  paddingVertical: 8,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Text style={{ fontSize: 14, fontWeight: '600', color: palette.primary }}>
                  {copy.triageResetFilter}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      <View
        style={{
          gap: 10,
          borderTopWidth: triage.total > 0 ? 1 : 0,
          borderTopColor: palette.border,
          paddingTop: triage.total > 0 ? 10 : 0,
        }}
      >
        <View style={styles.row}>
          <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
            {copy.quickShareHeading}
          </Text>
          <View style={styles.actionsRow}>
            <Badge label={copy.quickSharePublishedBadge} tone="info" />
            <Badge label={copy.quickShareOfflineBadge} tone="success" />
          </View>
        </View>

        <View style={styles.actionsRow}>
          {QUICK_SHARE_PRESETS.map((preset) => {
            const selected = selectedPreset === preset;
            const label = copy.quickSharePresetLabels[preset];
            return (
              <Pressable
                key={preset}
                testID={`quick-share-preset-${preset}`}
                accessibilityRole="button"
                accessibilityLabel={label}
                accessibilityState={{ selected }}
                onPress={() => handleSelectPreset(preset)}
                style={{
                  minHeight: 44,
                  minWidth: 44,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: selected ? palette.primary : palette.border,
                  backgroundColor: selected ? palette.primary : palette.background,
                  paddingHorizontal: 14,
                  paddingVertical: 8,
                  alignItems: 'center',
                  justifyContent: 'center',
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

        {quickShare.ok ? (
          <View style={styles.actionsRow}>
            <PrimaryButton
              label={copy.quickShareShareButton}
              accessibilityLabel={copy.quickShareShareButtonA11y(presetLabel)}
              busy={busyMode === 'share'}
              disabled={busyMode !== null}
              onPress={() => void handleShare()}
            />
            <SecondaryButton
              label={copy.quickShareCopyButton}
              accessibilityLabel={copy.quickShareCopyButtonA11y(presetLabel)}
              busy={busyMode === 'copy'}
              disabled={busyMode !== null}
              onPress={() => void handleCopy()}
            />
          </View>
        ) : (
          <View testID="quick-share-blocked-notice">
            <Banner
              tone={quickShare.reason === 'tainted' ? 'warn' : 'info'}
              {...(quickShare.reason === 'tainted' ? ALERT_A11Y : {})}
            >
              <Body tone={quickShare.reason === 'tainted' ? 'warning' : 'muted'}>
                {copy.quickShareBlockedByReason[quickShare.reason]}
              </Body>
            </Banner>
          </View>
        )}

        {feedback ? (
          <Banner
            tone={feedback.tone}
            {...(feedback.tone === 'danger' ? ALERT_A11Y : {})}
          >
            <Body tone={feedback.tone === 'danger' ? 'danger' : 'normal'}>{feedback.text}</Body>
          </Banner>
        ) : null}
      </View>
    </View>
  );
}
