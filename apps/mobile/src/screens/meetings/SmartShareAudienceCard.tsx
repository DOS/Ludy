// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Smart Post-Meeting Share & Audience Suggestions card (Issue #12525, ADR-0047 Safe):
// Hidden for viewers (0 RPCs), blocked on draft-only or tainted minutes, 4 deterministic VI/EN formats,
// native Share.share + Clipboard copy, 100% offline/AI-off compatible, fenced by serverUrl+orgSlug+userId+meetingId,
// meetingsCache.epoch(), and session.subscribe cleanup. Zero Unicode property regexes (Hermes-safe).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Clipboard, Share, Text, View } from 'react-native';
import { createSharePort, type SharePort } from '../../platform/share.ts';
import { clientFor, meetingsCache, session } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import type {
  MeetingResults,
  OrgMemberSummary,
  ResolvedMeetingLink,
} from './model.ts';
import {
  MOBILE_SMART_SHARE_FORMATS,
  MOBILE_SMART_SHARE_LOCALES,
  buildMobileSmartSharePack,
  buildMobileSmartShareScope,
  canShowMobileSmartShare,
  extractMobileSmartShareAudiences,
  getMobileSmartShareCopy,
  isMobileSmartShareSessionValid,
  isStrictSmartShareUserMatch,
  recommendMobileSmartShareFormat,
  scrubMobileExternalShareText,
  type MobileSmartShareAudienceChip,
  type MobileSmartShareAudienceKind,
  type MobileSmartShareFormat,
  type MobileSmartShareLocale,
} from './smart-share-model.ts';

export interface SmartShareAudienceCardProps {
  meetingId: string;
  meetingTitle: string | null | undefined;
  meetingVisibility?: string | null | undefined;
  heldAtLabel: string | null;
  results: MeetingResults | null | undefined;
  readers: readonly string[];
  orgMembers: readonly OrgMemberSummary[];
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  isReadOnly: boolean;
  hasLiveDetail: boolean;
  sharePort?: SharePort;
}

const ALERT_A11Y = {
  accessibilityRole: 'alert',
  accessibilityLiveRegion: 'assertive',
} as const;

const BIND_WAIT_INTERVAL_MS = 250;
const BIND_WAIT_ATTEMPTS = 40;
const UUID_EXACT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type FeedbackState = {
  readonly tone: 'info' | 'danger';
  readonly text: string;
};

function audienceKindLabel(
  kind: MobileSmartShareAudienceKind,
  copy: ReturnType<typeof getMobileSmartShareCopy>,
): string {
  switch (kind) {
    case 'party':
      return copy.kindParty;
    case 'deal':
      return copy.kindDeal;
    case 'project':
      return copy.kindProject;
    case 'reader':
      return copy.kindReader;
  }
}

export function SmartShareAudienceCard(props: SmartShareAudienceCardProps) {
  const {
    meetingId,
    meetingTitle,
    meetingVisibility,
    heldAtLabel,
    results,
    readers,
    orgMembers,
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    isReadOnly,
    hasLiveDetail,
    sharePort,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const copy = getMobileSmartShareCopy(locale);
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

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

  const gate = useMemo(
    () => canShowMobileSmartShare({ role, results }),
    [role, results],
  );

  const currentScope = buildMobileSmartShareScope(serverUrl, orgSlug, userId, meetingId);
  const mountedRef = useRef(true);
  const scopeRef = useRef(currentScope);
  const shareSeqRef = useRef(0);
  const copySeqRef = useRef(0);
  const sharingRef = useRef(false);
  const copyingRef = useRef(false);

  const [sessionRevision, setSessionRevision] = useState(0);
  const [outputLocale, setOutputLocale] = useState<MobileSmartShareLocale>(locale);
  const [format, setFormat] = useState<MobileSmartShareFormat>('client_safe');
  const [formatTouched, setFormatTouched] = useState(false);
  const [selectedAudienceIds, setSelectedAudienceIds] = useState<readonly string[]>([]);
  const [sharing, setSharing] = useState(false);
  const [copying, setCopying] = useState(false);
  const [feedback, setFeedback] = useState<FeedbackState | null>(null);

  function isBoundOnlineSessionActive(): boolean {
    const cur = session.state();
    return (
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isStrictSmartShareUserMatch(session.boundUserId(), userId)
    );
  }

  function isScopeSessionAlive(startScope: string, startEpoch: number, allowReadOnly: boolean): boolean {
    const cur = session.state();
    return (
      mountedRef.current &&
      isMobileSmartShareSessionValid({
        activeScope: startScope,
        currentScope: scopeRef.current,
        startEpoch,
        currentEpoch: meetingsCache.epoch(),
        sessionStatus: cur.status,
        sessionReadOnly: cur.status === 'active' ? cur.readOnly : undefined,
        sessionServerUrl: cur.status === 'active' ? cur.serverUrl : null,
        sessionOrgSlug: cur.status === 'active' ? cur.orgSlug : null,
        boundUserId: session.boundUserId(),
        serverUrl,
        orgSlug,
        userId,
        allowReadOnly,
      })
    );
  }

  function resetCardState() {
    shareSeqRef.current += 1;
    copySeqRef.current += 1;
    sharingRef.current = false;
    copyingRef.current = false;
    if (!mountedRef.current) return;
    setOutputLocale(locale);
    setFormat('client_safe');
    setFormatTouched(false);
    setSelectedAudienceIds([]);
    setSharing(false);
    setCopying(false);
    setFeedback(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      shareSeqRef.current += 1;
      copySeqRef.current += 1;
      sharingRef.current = false;
      copyingRef.current = false;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    resetCardState();
  }, [currentScope]);

  // Fence against org/account switches and cache epoch bumps via session.subscribe.
  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    let wasBound = isBoundOnlineSessionActive();
    const unsubscribe = session.subscribe(() => {
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      const curState = session.state();
      const isBound = isBoundOnlineSessionActive();
      const scopeMismatch =
        curState.status !== 'active' ||
        curState.serverUrl !== serverUrl ||
        curState.orgSlug !== orgSlug ||
        !isStrictSmartShareUserMatch(session.boundUserId(), userId);

      if (epochChanged || scopeMismatch) {
        resetCardState();
        if (typeof qc.removeQueries === 'function') {
          qc.removeQueries({ queryKey: ['meetings', 'smart-share-links'], exact: false });
        }
      }
      if (mountedRef.current && (epochChanged || scopeMismatch || isBound !== wasBound)) {
        setSessionRevision((n) => n + 1);
      }
      wasBound = isBound;
    });
    return () => {
      unsubscribe();
    };
  }, [qc, serverUrl, orgSlug, userId]);

  const hasStrictOnlineBinding = useMemo(
    () => isBoundOnlineSessionActive(),
    // sessionRevision triggers recomputation when session.subscribe notifies of a change.
    [serverUrl, orgSlug, userId, sessionRevision],
  );

  const hasUserId = typeof userId === 'string' && userId.trim() !== '';
  const awaitingBind = gate.allowed && !isReadOnly && hasLiveDetail && hasUserId && !hasStrictOnlineBinding;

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

  // Use an isolated query key so this read-only card never overwrites MeetingLinksCard's
  // `['meetings', 'links', ...]` observer options, revocation error wrapper, or module flags.
  // Mirror invalidations, fresh snapshots, and cache removals from `['meetings', 'links', ...]`
  // via QueryCache subscription so link/unlink mutations and session purges stay in sync.
  const linksQueryKey = useMemo(
    () => ['meetings', 'smart-share-links', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  useEffect(() => {
    if (typeof qc.getQueryCache !== 'function') return;
    const cache = qc.getQueryCache();
    if (!cache || typeof cache.subscribe !== 'function') return;
    const targetUser = userId ?? '';
    return cache.subscribe((event) => {
      const key = event.query?.queryKey;
      if (
        !Array.isArray(key) ||
        key.length < 6 ||
        key[0] !== 'meetings' ||
        key[1] !== 'links' ||
        key[2] !== serverUrl ||
        key[3] !== orgSlug ||
        key[4] !== targetUser ||
        key[5] !== meetingId
      ) {
        return;
      }
      if (event.type === 'removed') {
        if (typeof qc.removeQueries === 'function') {
          qc.removeQueries({ queryKey: linksQueryKey, exact: true });
        }
        return;
      }
      if (event.type === 'updated') {
        const actionType = event.action?.type;
        if (actionType === 'invalidate' && typeof qc.invalidateQueries === 'function') {
          void qc.invalidateQueries({ queryKey: linksQueryKey, exact: true });
        } else if (actionType === 'success' && typeof qc.setQueryData === 'function') {
          const snap = event.query.state?.data as { links?: readonly ResolvedMeetingLink[] } | undefined;
          if (snap && Array.isArray(snap.links)) {
            qc.setQueryData<readonly ResolvedMeetingLink[]>(linksQueryKey, snap.links);
          }
        }
      }
    });
  }, [qc, linksQueryKey, serverUrl, orgSlug, userId, meetingId]);

  const linksQueryEnabled = gate.allowed && hasStrictOnlineBinding && !isReadOnly && hasLiveDetail;
  const linksQuery = useQuery<readonly ResolvedMeetingLink[]>({
    queryKey: linksQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const startScope = currentScope;
      if (signal.aborted || !isScopeSessionAlive(startScope, startEpoch, false)) {
        throw new Error('stale-session');
      }
      try {
        const rawLinks = await client.meetings.links.list({ meetingId });
        if (signal.aborted || !isScopeSessionAlive(startScope, startEpoch, false)) {
          throw new Error('stale-session');
        }
        const safeRawLinks = Array.isArray(rawLinks) ? rawLinks : [];
        const dealLinks = safeRawLinks.filter(
          (link) =>
            link.kind === 'deal' &&
            (!link.label || link.label.trim().length === 0) &&
            UUID_EXACT_RE.test(link.targetId),
        );
        const projectLinks = safeRawLinks.filter(
          (link) =>
            link.kind === 'project' &&
            (!link.label || link.label.trim().length === 0) &&
            UUID_EXACT_RE.test(link.targetId),
        );
        const optionalClient = client as {
          crm?: { deals?: { get?: (args: { dealId: string }) => Promise<{ title?: string; partyName?: string }> } };
          projects?: { get?: (args: { id: string }) => Promise<{ name?: string }> };
        };
        const [dealsRes, projectsRes] = await Promise.all([
          Promise.allSettled(
            dealLinks.map((link) =>
              typeof optionalClient.crm?.deals?.get === 'function'
                ? optionalClient.crm.deals.get({ dealId: link.targetId })
                : Promise.resolve(null),
            ),
          ),
          Promise.allSettled(
            projectLinks.map((link) =>
              typeof optionalClient.projects?.get === 'function'
                ? optionalClient.projects.get({ id: link.targetId })
                : Promise.resolve(null),
            ),
          ),
        ]);
        if (signal.aborted || !isScopeSessionAlive(startScope, startEpoch, false)) {
          throw new Error('stale-session');
        }
        const dealNames = new Map<string, string>();
        dealsRes.forEach((res, idx) => {
          if (res.status === 'fulfilled' && res.value) {
            const title = typeof res.value.title === 'string' ? res.value.title.trim() : '';
            const partyName = typeof res.value.partyName === 'string' ? res.value.partyName.trim() : '';
            if (title.length > 0) {
              dealNames.set(dealLinks[idx]!.targetId, partyName.length > 0 ? `${title} (${partyName})` : title);
            }
          }
        });
        const projectNames = new Map<string, string>();
        projectsRes.forEach((res, idx) => {
          if (res.status === 'fulfilled' && res.value) {
            const name = typeof res.value.name === 'string' ? res.value.name.trim() : '';
            if (name.length > 0) {
              projectNames.set(projectLinks[idx]!.targetId, name);
            }
          }
        });
        return safeRawLinks.map((link) => {
          const rawLabel = typeof link.label === 'string' && link.label.trim().length > 0 ? link.label.trim() : null;
          const displayName =
            rawLabel ??
            (link.kind === 'deal'
              ? (dealNames.get(link.targetId) ?? null)
              : link.kind === 'project'
                ? (projectNames.get(link.targetId) ?? null)
                : null);
          return {
            id: link.id,
            meetingId: link.meetingId,
            kind: link.kind,
            targetId: link.targetId,
            displayName,
            createdBy: link.createdBy,
            createdAt: link.createdAt,
          };
        });
      } catch (error) {
        if (!signal.aborted && isScopeSessionAlive(startScope, startEpoch, false)) {
          void session.reportKernelError(error);
        }
        throw error;
      }
    },
    // Strictly 0 RPCs for viewer, unpublished/tainted, offline, or unbound session.
    enabled: linksQueryEnabled,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const linksLoading = linksQueryEnabled && linksQuery.isPending && !linksQuery.isError;
  const linksError = linksQueryEnabled && linksQuery.isError;

  const links = gate.allowed && Array.isArray(linksQuery.data) ? linksQuery.data : [];

  const audiences = useMemo(
    () =>
      gate.allowed
        ? extractMobileSmartShareAudiences({
            links,
            readers,
            orgMembers,
            publishedItems: results?.items,
            visibility: meetingVisibility,
            locale,
          })
        : [],
    [gate.allowed, links, readers, orgMembers, results?.items, meetingVisibility, locale],
  );

  useEffect(() => {
    if (formatTouched) return;
    setFormat(recommendMobileSmartShareFormat(audiences));
  }, [audiences, formatTouched]);

  useEffect(() => {
    setSelectedAudienceIds((prev) => {
      if (prev.length === 0) return prev;
      const valid = new Set(audiences.map((a) => a.id));
      const next = prev.filter((id) => valid.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [audiences]);

  const selectedAudiences = useMemo<MobileSmartShareAudienceChip[]>(
    () => audiences.filter((a) => selectedAudienceIds.includes(a.id)),
    [audiences, selectedAudienceIds],
  );

  const linkedContext = useMemo(
    () => ({
      parties: links.filter((l) => l.kind === 'party' && l.displayName).map((l) => l.displayName as string),
      deals: links.filter((l) => l.kind === 'deal' && l.displayName).map((l) => l.displayName as string),
      projects: links.filter((l) => l.kind === 'project' && l.displayName).map((l) => l.displayName as string),
    }),
    [links],
  );

  const pack = useMemo(
    () =>
      buildMobileSmartSharePack({
        role,
        results,
        format,
        locale: outputLocale,
        title: meetingTitle,
        heldAtLabel,
        orgMembers,
        selectedAudiences,
        linkedContext,
      }),
    [role, results, format, outputLocale, meetingTitle, heldAtLabel, orgMembers, selectedAudiences, linkedContext],
  );

  // Hard ADR-0047 guard: strictly hidden for viewer, draft-only, or tainted minutes.
  if (!gate.allowed) {
    return null;
  }

  function handleToggleAudience(id: string) {
    setFeedback(null);
    setSelectedAudienceIds((prev) =>
      prev.includes(id) ? prev.filter((existing) => existing !== id) : [...prev, id],
    );
  }

  function handleSelectFormat(next: MobileSmartShareFormat) {
    setFormatTouched(true);
    if (next !== format) {
      setFormat(next);
      setFeedback(null);
    }
  }

  function handleSelectLocale(next: MobileSmartShareLocale) {
    if (next !== outputLocale) {
      setOutputLocale(next);
      setFeedback(null);
    }
  }

  async function handleShareNative() {
    if (!pack.ok || sharingRef.current) return;
    sharingRef.current = true;
    const seq = ++shareSeqRef.current;
    const startScope = currentScope;
    const startEpoch = meetingsCache.epoch();
    setSharing(true);
    setFeedback(null);
    try {
      const isExternalFormat = format === 'client_safe' || format === 'zalo_quick';
      const fallbackTitle = isExternalFormat
        ? (meetingTitle ? scrubMobileExternalShareText(meetingTitle).trim() : '')
        : (meetingTitle?.trim() ?? '');
      const outcome = await activeSharePort.shareText({
        title: pack.subject ?? (fallbackTitle.length > 0 ? fallbackTitle : undefined),
        message: pack.text,
      });
      if (!isScopeSessionAlive(startScope, startEpoch, true) || shareSeqRef.current !== seq) {
        return;
      }
      if (outcome === 'shared') {
        setFeedback({ tone: 'info', text: copy.sharedStatus });
      } else if (outcome === 'dismissed') {
        setFeedback({ tone: 'info', text: copy.shareDismissedStatus });
      } else {
        setFeedback({ tone: 'danger', text: copy.shareFailedStatus });
      }
    } finally {
      if (shareSeqRef.current === seq) {
        sharingRef.current = false;
        if (mountedRef.current) {
          setSharing(false);
        }
      }
    }
  }

  async function handleCopy() {
    if (!pack.ok || copyingRef.current) return;
    copyingRef.current = true;
    const seq = ++copySeqRef.current;
    const startScope = currentScope;
    const startEpoch = meetingsCache.epoch();
    setCopying(true);
    setFeedback(null);
    try {
      const ok = await activeSharePort.copyText(pack.text);
      if (!isScopeSessionAlive(startScope, startEpoch, true) || copySeqRef.current !== seq) {
        return;
      }
      setFeedback(
        ok
          ? { tone: 'info', text: copy.copiedStatus }
          : { tone: 'danger', text: copy.copyFailedStatus },
      );
    } finally {
      if (copySeqRef.current === seq) {
        copyingRef.current = false;
        if (mountedRef.current) {
          setCopying(false);
        }
      }
    }
  }

  return (
    <View
      testID="smart-share-audience-card"
      style={[
        styles.card,
        {
          borderColor: palette.border,
          backgroundColor: palette.surface,
          gap: 12,
        },
      ]}
    >
      <View style={{ gap: 6 }}>
        <SectionHeading>{copy.title}</SectionHeading>
        <Body tone="muted">{copy.subtitle}</Body>
        <View style={styles.actionsRow}>
          <Badge label={copy.publishedOnlyBadge} tone="info" />
          <Badge label={copy.offlineReadyBadge} tone="success" />
        </View>
      </View>

      {/* Audience suggestions */}
      <View style={{ gap: 6 }}>
        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
          {copy.audiencesHeading}
        </Text>
        {linksLoading ? (
          <Body tone="muted">
            {locale === 'en'
              ? 'Loading linked contacts and projects...'
              : 'Đang tải gợi ý khách hàng và dự án liên kết...'}
          </Body>
        ) : null}
        {linksError ? (
          <Banner tone="warn" {...ALERT_A11Y}>
            <View style={{ gap: 8 }}>
              <Body>
                {locale === 'en'
                  ? 'Could not load linked contacts and projects.'
                  : 'Không tải được gợi ý khách hàng và dự án liên kết.'}
              </Body>
              <SecondaryButton
                label={locale === 'en' ? 'Retry links' : 'Thử lại tải liên kết'}
                onPress={() => {
                  void linksQuery.refetch();
                }}
              />
            </View>
          </Banner>
        ) : null}
        {audiences.length > 0 ? (
          <>
            <Body tone="muted">{copy.audiencesHint}</Body>
            <View style={styles.actionsRow}>
              {audiences.map((chip) => (
                <ChoiceChip
                  key={chip.id}
                  label={`${chip.label} (${audienceKindLabel(chip.kind, copy)})`}
                  selected={selectedAudienceIds.includes(chip.id)}
                  onPress={() => handleToggleAudience(chip.id)}
                />
              ))}
            </View>
          </>
        ) : !linksLoading && !linksError ? (
          <Body tone="muted">{copy.audiencesEmpty}</Body>
        ) : null}
      </View>

      {/* Format selection */}
      <View style={{ gap: 6 }}>
        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
          {copy.formatsHeading}
        </Text>
        <View style={styles.actionsRow}>
          {MOBILE_SMART_SHARE_FORMATS.map((itemFormat) => (
            <ChoiceChip
              key={itemFormat}
              label={copy.formatLabels[itemFormat]}
              selected={format === itemFormat}
              onPress={() => handleSelectFormat(itemFormat)}
            />
          ))}
        </View>
        <View style={styles.actionsRow}>
          {MOBILE_SMART_SHARE_LOCALES.map((loc) => (
            <ChoiceChip
              key={loc}
              label={loc === 'vi' ? copy.localeVi : copy.localeEn}
              selected={outputLocale === loc}
              onPress={() => handleSelectLocale(loc)}
            />
          ))}
        </View>
        <Body tone="muted">{copy.formatHints[format]}</Body>
      </View>

      {/* Redaction warning banner */}
      {pack.ok && pack.redaction.hasRedactionMarks ? (
        <Banner tone="warn" {...ALERT_A11Y}>
          <View style={{ gap: 4 }}>
            <Text style={[styles.cardTitle, { color: palette.warning }]}>
              {copy.redactionWarningTitle}
            </Text>
            <Body tone="warning">{copy.redactionWarningBody(pack.redaction.marks)}</Body>
          </View>
        </Banner>
      ) : null}

      {/* Preview */}
      {pack.ok ? (
        <View style={{ gap: 6 }}>
          <View style={styles.row}>
            <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
              {copy.previewHeading}
            </Text>
            <Badge
              label={
                pack.maxChars !== null
                  ? copy.zaloBudget(pack.charCount, pack.maxChars)
                  : copy.charCount(pack.charCount)
              }
              tone="info"
            />
          </View>
          {pack.subject ? (
            <Text style={[styles.meta, { color: palette.text }]}>
              {`${copy.subjectLabel}: ${pack.subject}`}
            </Text>
          ) : null}
          {pack.truncated ? (
            <Banner tone="warn" {...ALERT_A11Y}>
              <Body tone="warning">{copy.zaloTruncatedNotice}</Body>
            </Banner>
          ) : null}
          <View
            style={[
              styles.card,
              {
                borderColor: palette.border,
                backgroundColor: palette.background,
              },
            ]}
          >
            <Body>{pack.text}</Body>
          </View>
        </View>
      ) : (
        <Banner tone="info">
          <Body tone="muted">{copy.emptyNotice}</Body>
        </Banner>
      )}

      {/* Explicit user actions (zero auto-send) */}
      <View style={{ gap: 8 }}>
        <PrimaryButton
          label={copy.shareButton}
          busy={sharing}
          disabled={!pack.ok || sharing}
          onPress={() => void handleShareNative()}
        />
        <SecondaryButton
          label={copy.copyButton}
          busy={copying}
          disabled={!pack.ok || copying}
          onPress={() => void handleCopy()}
        />
      </View>

      {feedback ? (
        <Banner
          tone={feedback.tone}
          {...(feedback.tone === 'danger' ? ALERT_A11Y : {})}
        >
          <Body tone={feedback.tone === 'danger' ? 'danger' : 'normal'}>{feedback.text}</Body>
        </Banner>
      ) : null}

      <Body tone="muted">{copy.manualSendNotice}</Body>
    </View>
  );
}
