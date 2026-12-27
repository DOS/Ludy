// SPDX-License-Identifier: AGPL-3.0-only
// Compact Linked Context Bridge Strip mounted at top of Mobile MeetingDetailScreen Summary tab (#12687, Initiative 4G-3).
// Shares exact React Query key ['meetings', 'links', serverUrl, orgSlug, userId ?? '', meetingId] with MeetingLinksCard,
// falls back seamlessly to initialMeeting.links from meetingsCache offline, and enforces viewer & tenant/session boundaries.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { clientFor, meetingsCache, session } from '../../runtime.ts';
import { Badge, Body, SectionHeading } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import * as meetingActions from './actions.ts';
import type { MeetingActionFailureReason } from './actions.ts';
import {
  buildContextBridgeSummary,
  buildDetailBridgeTriageScope,
  getDetailBridgeTriageCopy,
  isStrictBridgeTriageUserMatch,
  type CachedMeetingLink,
  type ContextBridgeEntityKind,
  type ContextBridgePill,
} from './detail-bridge-triage-model.ts';
import type { MeetingLinksSnapshot } from './model.ts';

export interface MeetingDetailContextBridgeStripProps {
  meetingId: string;
  cachedLinks?: readonly CachedMeetingLink[] | null | undefined;
  openActionCount: number;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  isRecorder?: boolean;
  locale: Locale;
  isReadOnly: boolean;
  hasLiveDetail: boolean;
  resultsRestricted: boolean;
  accessRevoked: boolean;
  onOpenWebEntity?: (kind: ContextBridgeEntityKind, targetId: string) => void;
  onOpenLinksTab?: () => void;
  onScopeRevoked?: () => void;
  onMeetingNotFound?: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  scope?: string;
  epoch?: number;
};

const BIND_WAIT_INTERVAL_MS = 250;
const BIND_WAIT_ATTEMPTS = 40;

function readCacheEpoch(): number {
  return typeof meetingsCache?.epoch === 'function' ? meetingsCache.epoch() : 0;
}

function isStaleSessionError(
  error: { message?: string; reason?: MeetingActionFailureReason } | null | undefined,
): boolean {
  return error?.message === 'stale-session' && error.reason === undefined;
}

export function MeetingDetailContextBridgeStrip(props: MeetingDetailContextBridgeStripProps) {
  const {
    meetingId,
    cachedLinks,
    openActionCount,
    serverUrl,
    orgSlug,
    userId,
    role,
    isRecorder = false,
    locale,
    isReadOnly,
    hasLiveDetail,
    resultsRestricted,
    accessRevoked,
    onOpenWebEntity,
    onOpenLinksTab,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const copy = getDetailBridgeTriageCopy(locale);

  const currentScope = buildDetailBridgeTriageScope(serverUrl, orgSlug, userId, meetingId);
  const mountedRef = useRef(true);
  const scopeRef = useRef(currentScope);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);

  const [sessionRevision, setSessionRevision] = useState(0);

  function isBoundSessionScopeActive(): boolean {
    if (typeof session?.state !== 'function' || typeof session?.boundUserId !== 'function') {
      return false;
    }
    const cur = session.state();
    return (
      cur.status === 'active' &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isStrictBridgeTriageUserMatch(session.boundUserId(), userId)
    );
  }

  function isBoundOnlineSessionActive(): boolean {
    if (!isBoundSessionScopeActive()) return false;
    const cur = session.state();
    return cur.status === 'active' && !cur.readOnly;
  }

  function purgeLinksQueries(): void {
    const filter = {
      queryKey: ['meetings', 'links', serverUrl, orgSlug, userId ?? ''] as const,
      exact: false,
    };
    if (typeof qc.cancelQueries === 'function') {
      try {
        void Promise.resolve(qc.cancelQueries(filter)).catch(() => undefined);
      } catch {
        // A failed cancel must never block cache removal or session teardown.
      }
    }
    if (typeof qc.removeQueries === 'function') {
      try {
        qc.removeQueries(filter);
      } catch {
        // Never block teardown on cache purge failure.
      }
    }
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      readCacheEpoch() === startEpoch &&
      isBoundOnlineSessionActive()
    );
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
  }, [currentScope]);

  useEffect(() => {
    if (typeof session?.subscribe !== 'function') return undefined;
    let observedEpoch = readCacheEpoch();
    let wasBound = isBoundOnlineSessionActive();
    const unsubscribe = session.subscribe(() => {
      const curEpoch = readCacheEpoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      const isBound = isBoundOnlineSessionActive();
      const curState = session.state();
      const scopeMismatch =
        curState.status !== 'active' ||
        curState.serverUrl !== serverUrl ||
        curState.orgSlug !== orgSlug ||
        !isStrictBridgeTriageUserMatch(session.boundUserId(), userId);

      if (epochChanged || scopeMismatch) {
        revokedErrRef.current = null;
        notFoundErrRef.current = null;
        purgeLinksQueries();
      }
      if (mountedRef.current && (epochChanged || scopeMismatch || isBound !== wasBound)) {
        setSessionRevision((n) => n + 1);
      }
      wasBound = isBound;
    });
    return () => {
      unsubscribe();
      // Org/user switch or lock/sign-out that unmounts the strip before its listener runs.
      if (!isBoundSessionScopeActive()) {
        purgeLinksQueries();
      }
    };
  }, [qc, serverUrl, orgSlug, userId]);

  const hasStrictOnlineBinding = useMemo(
    () => isBoundOnlineSessionActive(),
    [serverUrl, orgSlug, userId, sessionRevision],
  );

  const hasUserId = typeof userId === 'string' && userId.trim() !== '';
  const canQueryLiveLinks =
    !accessRevoked && !resultsRestricted && role !== 'viewer' && !isReadOnly && hasLiveDetail;
  const awaitingBind = canQueryLiveLinks && hasUserId && !hasStrictOnlineBinding;

  useEffect(() => {
    if (!awaitingBind) return;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const check = () => {
      timer = null;
      if (!mountedRef.current || scopeRef.current !== currentScope) return;
      if (isBoundOnlineSessionActive()) {
        setSessionRevision((n) => n + 1);
        return;
      }
      attempts += 1;
      if (attempts < BIND_WAIT_ATTEMPTS) {
        timer = setTimeout(check, BIND_WAIT_INTERVAL_MS);
      }
    };
    timer = setTimeout(check, 0);
    return () => {
      if (timer !== null) clearTimeout(timer);
    };
  }, [awaitingBind, currentScope]);

  // Exact shared React Query key with MeetingLinksCard (zero duplicate RPCs, unified cache).
  const linksQueryKey = useMemo(
    () => ['meetings', 'links', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const linksQuery = useQuery<MeetingLinksSnapshot, QueryReasonError>({
    queryKey: linksQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = readCacheEpoch();
      const activeScope = currentScope;
      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await meetingActions.loadMeetingLinks(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (!signal.aborted && isSameTenantEpoch(activeScope, startEpoch)) {
              void session.reportKernelError(err);
            }
          },
        },
        { meetingId, role },
      );

      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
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
    enabled: hasStrictOnlineBinding && canQueryLiveLinks,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const err = linksQuery.error;
    if (!err || isStaleSessionError(err)) {
      revokedErrRef.current = null;
      notFoundErrRef.current = null;
      return;
    }
    const isLiveScope =
      typeof err.scope === 'string' &&
      err.scope.toLowerCase() === currentScope &&
      typeof err.epoch === 'number' &&
      isSameTenantEpoch(currentScope, err.epoch);
    if (!isLiveScope) return;

    if ((err.reason === 'module-disabled' || err.reason === 'auth') && err !== revokedErrRef.current) {
      revokedErrRef.current = err;
      onScopeRevoked?.();
    } else if (err.reason === 'not-found' && err !== notFoundErrRef.current) {
      notFoundErrRef.current = err;
      onMeetingNotFound?.();
    }
  }, [linksQuery.error, currentScope, onScopeRevoked, onMeetingNotFound]);

  const summary = useMemo(
    () =>
      buildContextBridgeSummary({
        liveLinks: role === 'viewer' ? undefined : linksQuery.data?.links,
        cachedLinks,
        openActionCount,
        role,
        isRecorder,
        isReadOnly,
        resultsRestricted,
        accessRevoked,
        locale,
      }),
    [
      linksQuery.data?.links,
      cachedLinks,
      openActionCount,
      role,
      isRecorder,
      isReadOnly,
      resultsRestricted,
      accessRevoked,
      locale,
    ],
  );

  if (!summary.visible) {
    return null;
  }

  function handlePillPress(pill: ContextBridgePill) {
    if (!isReadOnly && pill.webPath !== null && typeof onOpenWebEntity === 'function') {
      onOpenWebEntity(pill.kind, pill.targetId);
      return;
    }
    if (summary.canViewLinks && typeof onOpenLinksTab === 'function') {
      onOpenLinksTab();
    }
  }

  return (
    <View
      testID="meeting-detail-context-bridge-strip"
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
        <SectionHeading>{copy.bridgeHeading}</SectionHeading>
        <View style={styles.actionsRow}>
          {summary.source === 'cache' ? (
            <Badge label={copy.bridgeCachedBadge} tone="info" />
          ) : null}
          {summary.openActionCount > 0 ? (
            <Badge
              label={copy.bridgeOpenActionsBadge(summary.openActionCount)}
              tone="warn"
            />
          ) : null}
        </View>
      </View>

      {summary.pills.length > 0 ? (
        <View style={styles.actionsRow}>
          {summary.pills.map((pill) => {
            const kindLabel = copy.bridgeKindLabels[pill.kind];
            const canOpenWeb = !isReadOnly && pill.webPath !== null && typeof onOpenWebEntity === 'function';
            const canJumpLinks = !canOpenWeb && summary.canViewLinks && typeof onOpenLinksTab === 'function';
            const interactive = canOpenWeb || canJumpLinks;
            const a11yLabel = canOpenWeb
              ? copy.bridgePillOpenWebA11y(kindLabel, pill.label)
              : canJumpLinks
                ? summary.canManageLinks
                  ? copy.bridgePillOpenLinksA11y(kindLabel, pill.label)
                  : copy.bridgePillViewLinksA11y(kindLabel, pill.label)
                : copy.bridgePillReadOnlyA11y(kindLabel, pill.label);
            return (
              <Pressable
                key={pill.key}
                testID={`context-bridge-pill-${pill.kind}-${pill.targetId}`}
                accessibilityRole="button"
                accessibilityLabel={a11yLabel}
                accessibilityState={{ disabled: !interactive }}
                disabled={!interactive}
                onPress={() => handlePillPress(pill)}
                style={{
                  minHeight: 44,
                  minWidth: 44,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: palette.border,
                  backgroundColor: palette.background,
                  paddingHorizontal: 14,
                  paddingVertical: 8,
                  alignItems: 'center',
                  justifyContent: 'center',
                  opacity: interactive ? 1 : 0.7,
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 14,
                    fontWeight: '600',
                    color: palette.text,
                  }}
                >
                  {`${kindLabel}: ${pill.label}`}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : (
        <Body tone="muted">{copy.bridgeEmptyHint}</Body>
      )}

      {summary.canViewLinks && typeof onOpenLinksTab === 'function' ? (
        <View style={styles.actionsRow}>
          <Pressable
            testID="context-bridge-manage-links"
            accessibilityRole="button"
            accessibilityLabel={
              summary.canManageLinks ? copy.bridgeManageLinksA11y : copy.bridgeViewLinksA11y
            }
            onPress={onOpenLinksTab}
            style={{
              minHeight: 44,
              minWidth: 44,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: palette.primary,
              backgroundColor: palette.background,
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
                color: palette.primary,
              }}
            >
              {summary.canManageLinks ? copy.bridgeManageLinks : copy.bridgeViewLinks}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
