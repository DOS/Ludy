// SPDX-License-Identifier: AGPL-3.0-only
// Collapsible @Vy Mobile Daily Brief card for the Teamwork workspace (issue #10137).
// Strictly Vy (gm) branding with zero coworker chat drawers, zero autonomous mutations,
// explicit tainted-AI vs deterministic AI-off notices, >=48px 1-tap quick actions,
// and (serverUrl, orgId, userId) encrypted offline cache.

import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { clientFor, session, t, teamworkBriefCache } from '../../runtime.ts';
import { Badge, Banner, Body, SecondaryButton } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, formatDateTimeShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  briefAiStateHintKey,
  briefPriorityGroupLabelKey,
  briefRiskBadgeLabelKey,
  briefRiskBadgeTone,
  briefSourceBadgeKey,
  isVyBriefAvailableForRole,
  loadTeamworkDailyBriefFromServer,
  selectBriefQuickActions,
  toCachedTeamworkDailyBriefSnapshot,
  type CachedTeamworkDailyBriefSnapshot,
} from './brief-cache.ts';

export interface VyDailyBriefCardProps {
  serverUrl: string;
  orgId: string | null;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  timeZone: string;
  isActiveTab: boolean;
  isOfflineOrReadOnly: boolean;
  onFocusToday?: () => void;
  onOpenAlerts?: () => void;
  onOpenApprovals?: () => void;
}

export function VyDailyBriefCard(props: VyDailyBriefCardProps) {
  const {
    serverUrl,
    orgId,
    orgSlug,
    userId,
    role,
    locale,
    timeZone,
    isActiveTab,
    isOfflineOrReadOnly,
    onFocusToday,
    onOpenAlerts,
    onOpenApprovals,
  } = props;
  const palette = usePalette();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const allowed = isVyBriefAvailableForRole(role);

  const [expanded, setExpanded] = useState(true);
  const [cachedBrief, setCachedBrief] = useState<CachedTeamworkDailyBriefSnapshot | null>(null);
  const [hydratingCache, setHydratingCache] = useState(true);
  const [moduleOff, setModuleOff] = useState(false);

  const activeScopeRef = useRef({ serverUrl, orgId, orgSlug, userId });
  activeScopeRef.current = { serverUrl, orgId, orgSlug, userId };

  const isScopeStillActive = useCallback((): boolean => {
    const cur = session.state();
    if (cur.status !== 'active') return false;
    if (cur.serverUrl !== serverUrl || cur.orgSlug !== orgSlug) return false;
    if (userId !== null) {
      const bound = session.boundUserId();
      if (bound !== null && bound !== userId) return false;
    }
    return (
      activeScopeRef.current.serverUrl === serverUrl &&
      activeScopeRef.current.orgId === orgId &&
      activeScopeRef.current.orgSlug === orgSlug &&
      activeScopeRef.current.userId === userId
    );
  }, [serverUrl, orgId, orgSlug, userId]);

  useEffect(() => {
    let cancelled = false;
    setCachedBrief(null);
    setModuleOff(false);

    if (!allowed || !userId) {
      setHydratingCache(false);
      return;
    }

    setHydratingCache(true);
    void (async () => {
      try {
        const loaded = orgId
          ? await teamworkBriefCache.load({ serverUrl, orgId, userId })
          : await teamworkBriefCache.loadByVerifiedSlug(serverUrl, orgSlug, userId);
        if (!cancelled && isScopeStillActive()) {
          setCachedBrief(loaded);
        }
      } finally {
        if (!cancelled) {
          setHydratingCache(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [allowed, serverUrl, orgId, orgSlug, userId, isScopeStillActive]);

  const briefQuery = useQuery({
    queryKey: ['teamwork', 'vy-daily-brief', serverUrl, orgSlug, orgId ?? '', userId ?? '', locale, timeZone],
    enabled: allowed && isActiveTab && !isOfflineOrReadOnly && !moduleOff,
    staleTime: 60_000,
    queryFn: async () => {
      const startEpoch = teamworkBriefCache.epoch();
      const outcome = await loadTeamworkDailyBriefFromServer(client, {
        language: locale,
        timeZone,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!outcome.ok) {
        if (outcome.kind === 'module-disabled') {
          if (isScopeStillActive()) {
            setModuleOff(true);
            setCachedBrief(null);
          }
          if (orgId && userId) {
            void teamworkBriefCache.clearScope({ serverUrl, orgId, userId });
          }
          return null;
        }
        if (outcome.kind === 'forbidden') {
          if (isScopeStillActive()) {
            setCachedBrief(null);
          }
          if (orgId && userId) {
            void teamworkBriefCache.clearScope({ serverUrl, orgId, userId });
          }
        }
        return null;
      }

      if (!isScopeStillActive()) return null;

      const snapshotWithoutVersion = toCachedTeamworkDailyBriefSnapshot(
        {
          serverUrl,
          orgId: orgId ?? '',
          orgSlug,
          userId: userId ?? '',
        },
        outcome.value,
      );
      if (orgId && userId) {
        const saved = await teamworkBriefCache.save(snapshotWithoutVersion, { expectedEpoch: startEpoch });
        if (saved && isScopeStillActive()) {
          setCachedBrief({ v: 1, ...snapshotWithoutVersion });
        }
      } else {
        setCachedBrief({ v: 1, ...snapshotWithoutVersion });
      }
      return outcome.value;
    },
  });

  if (!allowed || moduleOff) {
    return null;
  }

  const activeBrief = cachedBrief;
  if (!activeBrief && (hydratingCache || briefQuery.isPending)) {
    return (
      <View
        style={[
          styles.card,
          { backgroundColor: palette.surface, borderColor: palette.border },
        ]}
      >
        <View style={styles.row}>
          <ActivityIndicator accessibilityLabel={t('teamwork.brief.loading')} />
          <Text style={[styles.meta, { color: palette.muted, flex: 1 }]}>
            {t('teamwork.brief.loading')}
          </Text>
        </View>
      </View>
    );
  }

  if (!activeBrief) {
    return null;
  }

  const sourceKey = briefSourceBadgeKey(activeBrief.source, activeBrief.tainted);
  const stateHintKey = briefAiStateHintKey(activeBrief.aiState);
  const quickActions = selectBriefQuickActions({
    hasFocusToday: Boolean(onFocusToday),
    hasAlertsHandler: Boolean(onOpenAlerts),
    hasApprovalsHandler: Boolean(onOpenApprovals),
  });

  return (
    <View
      style={[
        styles.card,
        { backgroundColor: palette.surface, borderColor: palette.border },
      ]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('teamwork.brief.toggleA11y')}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((prev) => !prev)}
        style={[styles.row, { minHeight: 48 }]}
      >
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('teamwork.brief.heading')}
          </Text>
          <View style={styles.actionsRow}>
            <Badge
              label={t(sourceKey)}
              tone={activeBrief.source === 'ai' && activeBrief.tainted ? 'warn' : 'info'}
            />
            {activeBrief.counts.blockingAlertCount > 0 ? (
              <Badge
                label={t('teamwork.brief.riskBadge', {
                  label: t('teamwork.brief.risksHeading'),
                  count: String(activeBrief.counts.riskAlertCount),
                })}
                tone="danger"
              />
            ) : activeBrief.counts.riskAlertCount > 0 ? (
              <Badge
                label={t('teamwork.brief.riskBadge', {
                  label: t('teamwork.brief.risksHeading'),
                  count: String(activeBrief.counts.riskAlertCount),
                })}
                tone="warn"
              />
            ) : null}
          </View>
        </View>
        <Text style={[styles.buttonText, { color: palette.primary }]}>
          {expanded ? t('teamwork.brief.collapse') : t('teamwork.brief.expand')}
        </Text>
      </Pressable>

      {expanded ? (
        <View style={{ gap: 10 }}>
          {stateHintKey ? (
            <Banner tone={activeBrief.tainted ? 'warn' : 'info'}>
              <Body tone={activeBrief.tainted ? 'warning' : 'muted'}>
                {t(stateHintKey)}
              </Body>
            </Banner>
          ) : null}

          <View style={{ gap: 6 }}>
            {activeBrief.bullets.map((bullet, idx) => (
              <Text key={`bullet:${idx}`} style={[styles.body, { color: palette.text }]}>
                {bullet}
              </Text>
            ))}
          </View>

          {activeBrief.topPriorities.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={[styles.sectionTitle, { color: palette.text }]}>
                {t('teamwork.brief.prioritiesHeading')}
              </Text>
              {activeBrief.topPriorities.map((item) => (
                <View
                  key={`${item.kind}:${item.id}`}
                  style={[
                    styles.banner,
                    { backgroundColor: palette.background, borderColor: palette.border },
                  ]}
                >
                  <View style={styles.row}>
                    <Text style={[styles.body, { color: palette.text, flex: 1, fontWeight: '600' }]}>
                      {item.title}
                    </Text>
                    <Badge
                      label={t(briefPriorityGroupLabelKey(item.group, item.overdue))}
                      tone={item.overdue ? 'danger' : item.group === 'today' ? 'warn' : 'info'}
                    />
                  </View>
                  {item.dueOn || item.projectName ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {[
                        item.dueOn
                          ? t('teamwork.item.dueOn', { date: formatDateShort(item.dueOn, locale) })
                          : null,
                        item.projectName,
                      ]
                        .filter((part): part is string => Boolean(part))
                        .join(' | ')}
                    </Text>
                  ) : null}
                </View>
              ))}
            </View>
          ) : null}

          {activeBrief.riskBadges.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={[styles.sectionTitle, { color: palette.text }]}>
                {t('teamwork.brief.risksHeading')}
              </Text>
              <View style={styles.actionsRow}>
                {activeBrief.riskBadges.map((badge) => (
                  <Badge
                    key={badge.kind}
                    label={t('teamwork.brief.riskBadge', {
                      label: t(briefRiskBadgeLabelKey(badge.kind)),
                      count: String(badge.count),
                    })}
                    tone={briefRiskBadgeTone(badge.severity)}
                  />
                ))}
              </View>
            </View>
          ) : null}

          <View style={styles.actionsRow}>
            {quickActions.includes('focus-today') && onFocusToday ? (
              <SecondaryButton
                label={t('teamwork.brief.action.focusToday')}
                onPress={onFocusToday}
              />
            ) : null}
            {quickActions.includes('open-alerts') && onOpenAlerts ? (
              <SecondaryButton
                label={t('teamwork.brief.action.openAlerts')}
                onPress={onOpenAlerts}
              />
            ) : null}
            {quickActions.includes('open-approvals') && onOpenApprovals ? (
              <SecondaryButton
                label={t('teamwork.brief.action.openApprovals')}
                onPress={onOpenApprovals}
              />
            ) : null}
            {!isOfflineOrReadOnly ? (
              <SecondaryButton
                label={t('teamwork.brief.action.refresh')}
                busy={briefQuery.isRefetching}
                onPress={() => void briefQuery.refetch()}
              />
            ) : null}
          </View>

          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.brief.cachedAt', {
              time: formatDateTimeShort(new Date(activeBrief.savedAt).toISOString(), locale),
            })}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
