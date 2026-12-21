// SPDX-License-Identifier: AGPL-3.0-only
// 1-Tap Client Portal & Org Wiki/SOP Native Share sheet (Wave 35C Slice 3, Refs #10841).
// Strictly enforces ADR-0062 capability token hygiene: raw tokens live only in React state/ref,
// are never persisted to device storage, query caches, or logs, and are cleared immediately on close,
// lock, org switch, sign-out, or unmount. Private notes are strictly refused with zero RPC calls.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Clipboard, ScrollView, Share, Text, View } from 'react-native';
import { createSharePort, type SharePort } from '../../platform/share.ts';
import { deviceCrypto } from '../../platform/crypto.ts';
import { SERVER_POLICY, clientFor, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  DangerButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateTimeShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import type { TeamworkFeedbackBanner } from './MyWorkMobileView.tsx';
import type { CachedSopDocument } from './sop-cache.ts';
import {
  DEFAULT_NOTE_SHARE_EXPIRY_DAYS,
  DEFAULT_PORTAL_EXPIRY_DAYS,
  buildNoteShareUrl,
  buildPortalShareUrl,
  buildWikiShareUrl,
  canShareOrgDoc,
  canSharePortalLink,
  createNoteShareLinkOnServer,
  createPortalLinkOnServer,
  createWikiShareLinkOnServer,
  defaultPortalLinkLabel,
  deriveShareLinkState,
  loadOrgDocShareLinksOnServer,
  loadPortalLinksOnServer,
  revokeNoteShareLinkOnServer,
  revokePortalLinkOnServer,
  revokeWikiShareLinkOnServer,
  rotatePortalLinkOnServer,
  type EphemeralShareLink,
  type NoteShareLinkItem,
  type PortalLinkItem,
  type WikiShareLinkItem,
} from './share-links-model.ts';

export type ShareLinkSheetTarget =
  | {
      mode: 'portal';
      projectId: string;
      projectName: string;
      canManage: boolean;
    }
  | {
      mode: 'doc';
      doc: CachedSopDocument;
    };

export interface ShareLinkSheetProps {
  serverUrl: string;
  orgId: string | null;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  isOfflineOrReadOnly: boolean;
  target: ShareLinkSheetTarget;
  sharePort?: SharePort;
  onClose: () => void;
}

function linkStateTone(state: 'live' | 'expired' | 'revoked'): 'success' | 'warn' | 'danger' {
  if (state === 'live') return 'success';
  if (state === 'expired') return 'warn';
  return 'danger';
}

function linkStateLabel(state: 'live' | 'expired' | 'revoked'): string {
  if (state === 'live') return t('teamwork.share.stateLive');
  if (state === 'expired') return t('teamwork.share.stateExpired');
  return t('teamwork.share.stateRevoked');
}

export function ShareLinkSheet(props: ShareLinkSheetProps) {
  const {
    serverUrl,
    orgId,
    orgSlug,
    userId,
    role,
    locale,
    isOfflineOrReadOnly,
    target,
    onClose,
  } = props;
  const palette = usePalette();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const defaultSharePort = useMemo(
    () =>
      createSharePort({
        setClipboardString: (text) => Clipboard.setString(text),
        openShareSheet: (content) => Share.share(content),
        dismissedAction: Share.dismissedAction,
      }),
    [],
  );
  const sharePort = props.sharePort ?? defaultSharePort;

  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [portalLinks, setPortalLinks] = useState<PortalLinkItem[]>([]);
  const [portalCanManageOnServer, setPortalCanManageOnServer] = useState<boolean | null>(null);
  const [noteLinks, setNoteLinks] = useState<NoteShareLinkItem[]>([]);
  const [wikiLinks, setWikiLinks] = useState<WikiShareLinkItem[]>([]);
  const [wikiSupported, setWikiSupported] = useState(false);
  const [wikiCanManage, setWikiCanManage] = useState(false);
  const [ephemeralLink, setEphemeralLink] = useState<EphemeralShareLink | null>(null);
  const [creatingKind, setCreatingKind] = useState<'portal' | 'note' | 'wiki' | null>(null);
  const [rotatingLinkId, setRotatingLinkId] = useState<string | null>(null);
  const [revokingLinkId, setRevokingLinkId] = useState<string | null>(null);
  const [sharingUrl, setSharingUrl] = useState(false);
  const [copyingUrl, setCopyingUrl] = useState(false);
  const [feedback, setFeedback] = useState<TeamworkFeedbackBanner | null>(null);

  // Raw capability tokens live ONLY in component memory (state + ref), never in storage or logs.
  const ephemeralLinkRef = useRef<EphemeralShareLink | null>(null);
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const activeScopeRef = useRef({ serverUrl, orgId, orgSlug, userId });
  activeScopeRef.current = { serverUrl, orgId, orgSlug, userId };
  const isOfflineRef = useRef(isOfflineOrReadOnly);
  isOfflineRef.current = isOfflineOrReadOnly;
  const wasOfflineRef = useRef(isOfflineOrReadOnly);
  const roleRef = useRef(role);
  roleRef.current = role;
  const targetRef = useRef(target);
  targetRef.current = target;

  const targetKey =
    target.mode === 'portal'
      ? `portal:${target.projectId}:${String(target.canManage)}`
      : `doc:${target.doc.id}:${target.doc.visibility}:${target.doc.notebookId ?? ''}`;

  const clearEphemeralLink = useCallback(() => {
    ephemeralLinkRef.current = null;
    if (mountedRef.current) {
      setEphemeralLink(null);
    }
  }, []);

  const setEphemeralLinkSafe = useCallback((next: EphemeralShareLink | null) => {
    ephemeralLinkRef.current = next;
    if (mountedRef.current) {
      setEphemeralLink(next);
    }
  }, []);

  const isScopeStillActive = useCallback((): boolean => {
    if (!mountedRef.current) return false;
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
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      ephemeralLinkRef.current = null;
    };
  }, []);

  // Immediately clear any in-memory capability token and close if session locks, switches org, or signs out.
  useEffect(() => {
    const unsubscribe = session.subscribe(() => {
      const cur = session.state();
      const bound = cur.status === 'active' ? session.boundUserId() : null;
      const scopeMismatch =
        cur.status !== 'active' ||
        Boolean(cur.readOnly) ||
        cur.serverUrl !== serverUrl ||
        cur.orgSlug !== orgSlug ||
        (userId !== null && bound !== null && bound !== userId);
      if (scopeMismatch) {
        clearEphemeralLink();
        onCloseRef.current();
      }
    });
    return unsubscribe;
  }, [serverUrl, orgSlug, userId, clearEphemeralLink]);

  const portalAllowed =
    target.mode === 'portal' &&
    canSharePortalLink({ canManage: target.canManage, role }) &&
    portalCanManageOnServer !== false;

  const isPrivateDoc = target.mode === 'doc' && target.doc.visibility !== 'org';
  const docAllowed =
    target.mode === 'doc' &&
    !isPrivateDoc &&
    canShareOrgDoc({ doc: target.doc, role });
  const wikiAllowed =
    target.mode === 'doc' &&
    !isPrivateDoc &&
    wikiSupported &&
    wikiCanManage;

  const loadLinks = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setLoadError(null);

    if (isOfflineRef.current) {
      setLoading(false);
      return;
    }

    const curTarget = targetRef.current;
    const curRole = roleRef.current;

    if (curTarget.mode === 'portal') {
      if (!canSharePortalLink({ canManage: curTarget.canManage, role: curRole })) {
        setLoading(false);
        return;
      }
      setLoading(true);
      const outcome = await loadPortalLinksOnServer({
        client,
        projectId: curTarget.projectId,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (requestSeqRef.current !== seq || !isScopeStillActive()) return;
      setLoading(false);
      if (!outcome.ok) {
        if (outcome.kind === 'forbidden') {
          setPortalCanManageOnServer(false);
          setLoadError(t('teamwork.share.forbiddenPortal'));
        } else if (outcome.kind === 'mfa') {
          setLoadError(t('teamwork.error.mfa'));
        } else if (outcome.kind === 'auth') {
          setLoadError(t('teamwork.error.auth'));
        } else {
          setLoadError(t('teamwork.share.errorGeneric'));
        }
        return;
      }
      setPortalCanManageOnServer(outcome.value.canManage);
      setPortalLinks(outcome.value.links);
      return;
    }

    // Strict defense-in-depth: never issue any share-link RPC for private notes or unauthorized users.
    if (curTarget.doc.visibility !== 'org' || !canShareOrgDoc({ doc: curTarget.doc, role: curRole })) {
      setLoading(false);
      return;
    }

    setLoading(true);
    const outcome = await loadOrgDocShareLinksOnServer({
      client,
      doc: curTarget.doc,
      role: curRole,
      onKernelError: (err) => void session.reportKernelError(err),
    });
    if (requestSeqRef.current !== seq || !isScopeStillActive()) return;
    setLoading(false);
    if (!outcome.ok) {
      if (outcome.kind === 'forbidden') {
        setLoadError(
          outcome.code === 'NOTE_SHARE_ORG_ONLY'
            ? t('teamwork.share.privateRefused')
            : t('teamwork.share.forbiddenDoc'),
        );
      } else if (outcome.kind === 'mfa') {
        setLoadError(t('teamwork.error.mfa'));
      } else if (outcome.kind === 'auth') {
        setLoadError(t('teamwork.error.auth'));
      } else {
        setLoadError(t('teamwork.share.errorGeneric'));
      }
      return;
    }
    setNoteLinks(outcome.value.noteLinks);
    setWikiLinks(outcome.value.wikiLinks);
    setWikiSupported(outcome.value.wikiSupported);
    setWikiCanManage(outcome.value.wikiCanManage);
  }, [client, isScopeStillActive]);

  useEffect(() => {
    clearEphemeralLink();
    setFeedback(null);
    setLoadError(null);
    setPortalLinks([]);
    setPortalCanManageOnServer(null);
    setNoteLinks([]);
    setWikiLinks([]);
    setWikiSupported(false);
    setWikiCanManage(false);
    void loadLinks();
  }, [serverUrl, orgId, orgSlug, userId, targetKey, clearEphemeralLink, loadLinks]);

  // Reload links automatically when recovering from offline/read-only without clearing an active ephemeral link.
  useEffect(() => {
    const prevOffline = wasOfflineRef.current;
    wasOfflineRef.current = isOfflineOrReadOnly;
    if (prevOffline && !isOfflineOrReadOnly) {
      void loadLinks();
    }
  }, [isOfflineOrReadOnly, loadLinks]);

  const handleClose = useCallback(() => {
    clearEphemeralLink();
    onClose();
  }, [clearEphemeralLink, onClose]);

  const invokeNativeShare = useCallback(
    async (link: EphemeralShareLink, successOverride?: string) => {
      setSharingUrl(true);
      try {
        const result = await sharePort.shareText({
          title: link.title,
          message: link.url,
        });
        if (!isScopeStillActive()) return;
        if (result === 'shared') {
          setFeedback({
            tone: 'info',
            text: successOverride ?? t('teamwork.share.feedback.shared'),
          });
        } else if (result === 'dismissed') {
          setFeedback({
            tone: 'info',
            text: t('teamwork.share.feedback.dismissed'),
          });
        } else {
          setFeedback({
            tone: 'warn',
            text: t('teamwork.share.feedback.shareUnavailable'),
          });
        }
      } finally {
        if (mountedRef.current) setSharingUrl(false);
      }
    },
    [sharePort, isScopeStillActive],
  );

  const handleCopyEphemeral = useCallback(async () => {
    const current = ephemeralLinkRef.current;
    if (!current) return;
    setCopyingUrl(true);
    try {
      const ok = await sharePort.copyText(current.url);
      if (!isScopeStillActive()) return;
      setFeedback({
        tone: ok ? 'info' : 'warn',
        text: ok
          ? t('teamwork.share.feedback.copied')
          : t('teamwork.share.feedback.copyUnavailable'),
      });
    } finally {
      if (mountedRef.current) setCopyingUrl(false);
    }
  }, [sharePort, isScopeStillActive]);

  const handleCreatePortalLink = useCallback(async () => {
    if (target.mode !== 'portal' || !portalAllowed || isOfflineOrReadOnly || creatingKind !== null) {
      return;
    }
    setCreatingKind('portal');
    setFeedback(null);
    try {
      const label = defaultPortalLinkLabel(target.projectName, locale);
      const outcome = await createPortalLinkOnServer({
        client,
        projectId: target.projectId,
        label,
        expiresInDays: DEFAULT_PORTAL_EXPIRY_DAYS,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!isScopeStillActive()) return;
      if (!outcome.ok) {
        setFeedback({
          tone: 'danger',
          text:
            outcome.kind === 'forbidden'
              ? t('teamwork.share.forbiddenPortal')
              : outcome.kind === 'mfa'
                ? t('teamwork.error.mfa')
                : outcome.kind === 'auth'
                  ? t('teamwork.error.auth')
                  : t('teamwork.share.feedback.actionFailed'),
        });
        return;
      }

      const url = buildPortalShareUrl(
        serverUrl,
        {
          portalPath: outcome.value.portalPath,
          token: outcome.value.token,
        },
        { policy: SERVER_POLICY },
      );
      void loadLinks();
      if (!url) {
        clearEphemeralLink();
        setFeedback({ tone: 'danger', text: t('teamwork.share.feedback.invalidOrigin') });
        return;
      }

      const nextLink: EphemeralShareLink = {
        kind: 'portal',
        linkId: outcome.value.link.id,
        url,
        title: outcome.value.link.label || target.projectName,
        expiresAt: outcome.value.link.expiresAt,
      };
      setEphemeralLinkSafe(nextLink);
      await invokeNativeShare(nextLink);
    } finally {
      if (mountedRef.current) setCreatingKind(null);
    }
  }, [
    target,
    portalAllowed,
    isOfflineOrReadOnly,
    creatingKind,
    locale,
    client,
    isScopeStillActive,
    serverUrl,
    loadLinks,
    clearEphemeralLink,
    setEphemeralLinkSafe,
    invokeNativeShare,
  ]);

  const runRotatePortalLink = useCallback(
    async (link: PortalLinkItem) => {
      if (
        !isScopeStillActive() ||
        target.mode !== 'portal' ||
        !portalAllowed ||
        isOfflineOrReadOnly ||
        rotatingLinkId !== null
      ) {
        return;
      }
      setRotatingLinkId(link.id);
      setFeedback(null);
      try {
        const outcome = await rotatePortalLinkOnServer({
          client,
          portalLinkId: link.id,
          expiresInDays: DEFAULT_PORTAL_EXPIRY_DAYS,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return;
        if (!outcome.ok) {
          setFeedback({
            tone: 'danger',
            text:
              outcome.kind === 'forbidden'
                ? t('teamwork.share.forbiddenPortal')
                : outcome.kind === 'mfa'
                  ? t('teamwork.error.mfa')
                  : outcome.kind === 'auth'
                    ? t('teamwork.error.auth')
                    : t('teamwork.share.feedback.actionFailed'),
          });
          return;
        }
        const url = buildPortalShareUrl(
          serverUrl,
          {
            portalPath: outcome.value.portalPath,
            token: outcome.value.token,
          },
          { policy: SERVER_POLICY },
        );
        void loadLinks();
        if (!url) {
          clearEphemeralLink();
          setFeedback({ tone: 'danger', text: t('teamwork.share.feedback.invalidOrigin') });
          return;
        }
        const nextLink: EphemeralShareLink = {
          kind: 'portal',
          linkId: outcome.value.link.id,
          url,
          title: outcome.value.link.label || target.projectName,
          expiresAt: outcome.value.link.expiresAt,
        };
        setEphemeralLinkSafe(nextLink);
        await invokeNativeShare(nextLink, t('teamwork.share.feedback.rotated'));
      } finally {
        if (mountedRef.current) setRotatingLinkId(null);
      }
    },
    [
      target,
      portalAllowed,
      isOfflineOrReadOnly,
      rotatingLinkId,
      client,
      isScopeStillActive,
      serverUrl,
      loadLinks,
      clearEphemeralLink,
      setEphemeralLinkSafe,
      invokeNativeShare,
    ],
  );

  const confirmRotatePortalLink = useCallback(
    (link: PortalLinkItem) => {
      Alert.alert(
        t('teamwork.share.rotateConfirmTitle'),
        t('teamwork.share.rotateConfirmBody', { label: link.label }),
        [
          { text: t('teamwork.share.cancel'), style: 'cancel' },
          {
            text: t('teamwork.share.rotateConfirmAction'),
            style: 'destructive',
            onPress: () => {
              void runRotatePortalLink(link);
            },
          },
        ],
      );
    },
    [runRotatePortalLink],
  );

  const runRevokeLink = useCallback(
    async (kind: 'portal' | 'note' | 'wiki', linkId: string) => {
      if (!isScopeStillActive() || isOfflineOrReadOnly || revokingLinkId !== null) return;
      if (kind === 'portal' && !portalAllowed) return;
      if (kind === 'note' && !docAllowed) return;
      if (kind === 'wiki' && (!wikiAllowed || !wikiSupported)) return;
      setRevokingLinkId(linkId);
      setFeedback(null);
      try {
        const outcome =
          kind === 'portal'
            ? await revokePortalLinkOnServer({
                client,
                portalLinkId: linkId,
                crypto: deviceCrypto,
                onKernelError: (err) => void session.reportKernelError(err),
              })
            : kind === 'note'
              ? await revokeNoteShareLinkOnServer({
                  client,
                  shareLinkId: linkId,
                  onKernelError: (err) => void session.reportKernelError(err),
                })
              : await revokeWikiShareLinkOnServer({
                  client,
                  shareLinkId: linkId,
                  onKernelError: (err) => void session.reportKernelError(err),
                });
        if (!isScopeStillActive()) return;
        if (!outcome.ok) {
          setFeedback({
            tone: 'danger',
            text:
              outcome.kind === 'forbidden'
                ? kind === 'portal'
                  ? t('teamwork.share.forbiddenPortal')
                  : t('teamwork.share.forbiddenDoc')
                : outcome.kind === 'mfa'
                  ? t('teamwork.error.mfa')
                  : outcome.kind === 'auth'
                    ? t('teamwork.error.auth')
                    : t('teamwork.share.feedback.actionFailed'),
          });
          return;
        }
        if (ephemeralLinkRef.current?.linkId === linkId) {
          clearEphemeralLink();
        }
        setFeedback({ tone: 'info', text: t('teamwork.share.feedback.revoked') });
        void loadLinks();
      } finally {
        if (mountedRef.current) setRevokingLinkId(null);
      }
    },
    [
      isScopeStillActive,
      isOfflineOrReadOnly,
      revokingLinkId,
      portalAllowed,
      docAllowed,
      wikiAllowed,
      wikiSupported,
      client,
      clearEphemeralLink,
      loadLinks,
    ],
  );

  const confirmRevokeLink = useCallback(
    (kind: 'portal' | 'note' | 'wiki', linkId: string) => {
      Alert.alert(
        t('teamwork.share.revokeConfirmTitle'),
        t('teamwork.share.revokeConfirmBody'),
        [
          { text: t('teamwork.share.cancel'), style: 'cancel' },
          {
            text: t('teamwork.share.revokeConfirmAction'),
            style: 'destructive',
            onPress: () => {
              void runRevokeLink(kind, linkId);
            },
          },
        ],
      );
    },
    [runRevokeLink],
  );

  const handleCreateDocLink = useCallback(
    async (kind: 'note' | 'wiki') => {
      if (target.mode !== 'doc' || isOfflineOrReadOnly || creatingKind !== null) return;
      if (target.doc.visibility !== 'org') {
        setFeedback({ tone: 'danger', text: t('teamwork.share.privateRefused') });
        return;
      }
      if (kind === 'note' && !docAllowed) return;
      if (kind === 'wiki' && (!wikiAllowed || !wikiSupported)) return;

      setCreatingKind(kind);
      setFeedback(null);
      try {
        const outcome =
          kind === 'note'
            ? await createNoteShareLinkOnServer({
                client,
                doc: target.doc,
                expiresInDays: DEFAULT_NOTE_SHARE_EXPIRY_DAYS,
                onKernelError: (err) => void session.reportKernelError(err),
              })
            : await createWikiShareLinkOnServer({
                client,
                doc: target.doc,
                expiresInDays: DEFAULT_NOTE_SHARE_EXPIRY_DAYS,
                onKernelError: (err) => void session.reportKernelError(err),
              });
        if (!isScopeStillActive()) return;
        if (!outcome.ok) {
          setFeedback({
            tone: 'danger',
            text:
              outcome.code === 'NOTE_SHARE_ORG_ONLY' || outcome.code === 'NOTEBOOK_SHARE_ORG_ONLY'
                ? t('teamwork.share.privateRefused')
                : outcome.kind === 'forbidden'
                  ? t('teamwork.share.forbiddenDoc')
                  : outcome.kind === 'mfa'
                    ? t('teamwork.error.mfa')
                    : outcome.kind === 'auth'
                      ? t('teamwork.error.auth')
                      : t('teamwork.share.feedback.actionFailed'),
          });
          return;
        }

        const url =
          kind === 'note'
            ? buildNoteShareUrl(serverUrl, outcome.value.token, { policy: SERVER_POLICY })
            : buildWikiShareUrl(serverUrl, outcome.value.token, { policy: SERVER_POLICY });
        void loadLinks();
        if (!url) {
          clearEphemeralLink();
          setFeedback({ tone: 'danger', text: t('teamwork.share.feedback.invalidOrigin') });
          return;
        }

        const nextLink: EphemeralShareLink = {
          kind,
          linkId: outcome.value.link.id,
          url,
          title: target.doc.title,
          expiresAt: outcome.value.link.expiresAt,
        };
        setEphemeralLinkSafe(nextLink);
        await invokeNativeShare(nextLink);
      } finally {
        if (mountedRef.current) setCreatingKind(null);
      }
    },
    [
      target,
      isOfflineOrReadOnly,
      creatingKind,
      docAllowed,
      wikiAllowed,
      wikiSupported,
      client,
      isScopeStillActive,
      serverUrl,
      loadLinks,
      clearEphemeralLink,
      setEphemeralLinkSafe,
      invokeNativeShare,
    ],
  );

  const anyMutating = creatingKind !== null || rotatingLinkId !== null || revokingLinkId !== null;

  return (
    <ScrollView
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
    >
      <View style={styles.row}>
        <SecondaryButton
          label={t('teamwork.share.close')}
          accessibilityLabel={t('teamwork.share.close')}
          onPress={handleClose}
        />
      </View>

      <Title>
        {target.mode === 'portal' ? t('teamwork.share.portalTitle') : t('teamwork.share.docTitle')}
      </Title>
      <Body tone="muted">
        {target.mode === 'portal'
          ? t('teamwork.share.portalSubtitle')
          : t('teamwork.share.docSubtitle')}
      </Body>

      <Text style={[styles.cardTitle, { color: palette.text }]}>
        {target.mode === 'portal' ? target.projectName : target.doc.title}
      </Text>

      <Banner tone="info">
        <Body tone="muted">{t('teamwork.share.adrNotice')}</Body>
      </Banner>

      {isOfflineOrReadOnly ? (
        <Banner tone="warn">
          <Body tone="warning">{t('teamwork.share.offlineBanner')}</Body>
        </Banner>
      ) : null}

      {feedback ? (
        <Banner tone={feedback.tone}>
          <Body
            tone={
              feedback.tone === 'danger'
                ? 'danger'
                : feedback.tone === 'warn'
                  ? 'warning'
                  : 'normal'
            }
          >
            {feedback.text}
          </Body>
        </Banner>
      ) : null}

      {ephemeralLink ? (
        <View
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.primary },
          ]}
        >
          <SectionHeading>{t('teamwork.share.ephemeralHeading')}</SectionHeading>
          <Body tone="muted">{t('teamwork.share.ephemeralHint')}</Body>
          <Text
            selectable
            style={[
              styles.body,
              {
                color: palette.text,
                backgroundColor: palette.background,
                padding: 10,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: palette.border,
              },
            ]}
          >
            {ephemeralLink.url}
          </Text>
          {ephemeralLink.expiresAt ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.share.expiresAt', {
                time: formatDateTimeShort(ephemeralLink.expiresAt, locale),
              })}
            </Text>
          ) : null}
          <View style={styles.actionsRow}>
            <PrimaryButton
              label={sharingUrl ? t('teamwork.share.sharing') : t('teamwork.share.shareAgain')}
              busy={sharingUrl}
              disabled={sharingUrl || copyingUrl}
              onPress={() => void invokeNativeShare(ephemeralLink)}
            />
            <SecondaryButton
              label={copyingUrl ? t('teamwork.share.copying') : t('teamwork.share.copyButton')}
              busy={copyingUrl}
              disabled={sharingUrl || copyingUrl}
              onPress={() => void handleCopyEphemeral()}
            />
            <SecondaryButton
              label={t('teamwork.share.dismissLink')}
              onPress={clearEphemeralLink}
            />
          </View>
        </View>
      ) : null}

      {target.mode === 'portal' && !portalAllowed ? (
        <Banner tone="danger">
          <Body tone="danger">{t('teamwork.share.forbiddenPortal')}</Body>
        </Banner>
      ) : null}

      {target.mode === 'doc' && isPrivateDoc ? (
        <Banner tone="danger">
          <Body tone="danger">{t('teamwork.share.privateRefused')}</Body>
        </Banner>
      ) : target.mode === 'doc' && !docAllowed ? (
        <Banner tone="danger">
          <Body tone="danger">{t('teamwork.share.forbiddenDoc')}</Body>
        </Banner>
      ) : null}

      {loadError ? (
        <Banner tone="danger">
          <Body tone="danger">{loadError}</Body>
          {!isOfflineOrReadOnly ? (
            <View style={styles.actionsRow}>
              <SecondaryButton label={t('teamwork.refresh')} onPress={() => void loadLinks()} />
            </View>
          ) : null}
        </Banner>
      ) : null}

      {loading ? (
        <View style={styles.row}>
          <ActivityIndicator accessibilityLabel={t('teamwork.share.loading')} />
          <Text style={[styles.meta, { color: palette.muted, flex: 1 }]}>
            {t('teamwork.share.loading')}
          </Text>
        </View>
      ) : null}

      {target.mode === 'portal' && portalAllowed ? (
        <View style={{ gap: 12 }}>
          <View style={styles.actionsRow}>
            <PrimaryButton
              label={
                creatingKind === 'portal'
                  ? t('teamwork.share.creating')
                  : t('teamwork.share.createPortalButton')
              }
              busy={creatingKind === 'portal'}
              disabled={isOfflineOrReadOnly || anyMutating}
              onPress={() => void handleCreatePortalLink()}
            />
          </View>

          <SectionHeading>
            {t('teamwork.share.portalLinksHeading', { count: String(portalLinks.length) })}
          </SectionHeading>

          {portalLinks.length === 0 && !loading ? (
            <Body tone="muted">{t('teamwork.share.portalLinksEmpty')}</Body>
          ) : (
            portalLinks.map((link) => {
              const state = deriveShareLinkState(link);
              const isLive = state === 'live';
              const isRotating = rotatingLinkId === link.id;
              const isRevoking = revokingLinkId === link.id;
              return (
                <View
                  key={link.id}
                  style={[
                    styles.card,
                    { backgroundColor: palette.surface, borderColor: palette.border },
                  ]}
                >
                  <View style={styles.row}>
                    <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                      {link.label}
                    </Text>
                    <Badge label={linkStateLabel(state)} tone={linkStateTone(state)} />
                  </View>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.share.expiresAt', {
                      time: formatDateTimeShort(link.expiresAt, locale),
                    })}
                  </Text>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.share.createdAt', {
                      time: formatDateTimeShort(link.createdAt, locale),
                    })}
                  </Text>
                  {isLive ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.share.existingTokenHidden')}
                    </Text>
                  ) : null}
                  {state !== 'revoked' ? (
                    <View style={styles.actionsRow}>
                      {isLive ? (
                        <SecondaryButton
                          label={
                            isRotating
                              ? t('teamwork.share.rotating')
                              : t('teamwork.share.rotateButton')
                          }
                          busy={isRotating}
                          disabled={isOfflineOrReadOnly || anyMutating}
                          onPress={() => confirmRotatePortalLink(link)}
                        />
                      ) : null}
                      <DangerButton
                        label={
                          isRevoking
                            ? t('teamwork.share.revoking')
                            : t('teamwork.share.revokeButton')
                        }
                        busy={isRevoking}
                        disabled={isOfflineOrReadOnly || anyMutating}
                        onPress={() => confirmRevokeLink('portal', link.id)}
                      />
                    </View>
                  ) : null}
                </View>
              );
            })
          )}
        </View>
      ) : null}

      {target.mode === 'doc' && docAllowed ? (
        <View style={{ gap: 14 }}>
          <View style={styles.actionsRow}>
            <PrimaryButton
              label={
                creatingKind === 'note'
                  ? t('teamwork.share.creating')
                  : t('teamwork.share.createPageButton')
              }
              busy={creatingKind === 'note'}
              disabled={isOfflineOrReadOnly || anyMutating}
              onPress={() => void handleCreateDocLink('note')}
            />
            {wikiAllowed && wikiSupported ? (
              <SecondaryButton
                label={
                  creatingKind === 'wiki'
                    ? t('teamwork.share.creating')
                    : t('teamwork.share.createWikiButton')
                }
                busy={creatingKind === 'wiki'}
                disabled={isOfflineOrReadOnly || anyMutating}
                onPress={() => void handleCreateDocLink('wiki')}
              />
            ) : null}
          </View>

          <SectionHeading>
            {t('teamwork.share.pageLinksHeading', { count: String(noteLinks.length) })}
          </SectionHeading>
          {noteLinks.length === 0 && !loading ? (
            <Body tone="muted">{t('teamwork.share.pageLinksEmpty')}</Body>
          ) : (
            noteLinks.map((link) => {
              const state = deriveShareLinkState(link);
              const isRevoking = revokingLinkId === link.id;
              return (
                <View
                  key={`note-link:${link.id}`}
                  style={[
                    styles.card,
                    { backgroundColor: palette.surface, borderColor: palette.border },
                  ]}
                >
                  <View style={styles.row}>
                    <Badge label={linkStateLabel(state)} tone={linkStateTone(state)} />
                    <Text style={[styles.meta, { color: palette.muted, flex: 1 }]}>
                      {link.expiresAt
                        ? t('teamwork.share.expiresAt', {
                            time: formatDateTimeShort(link.expiresAt, locale),
                          })
                        : t('teamwork.share.noExpiry')}
                    </Text>
                  </View>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.share.createdAt', {
                      time: formatDateTimeShort(link.createdAt, locale),
                    })}
                  </Text>
                  {state !== 'revoked' ? (
                    <View style={styles.actionsRow}>
                      <DangerButton
                        label={
                          isRevoking
                            ? t('teamwork.share.revoking')
                            : t('teamwork.share.revokeButton')
                        }
                        busy={isRevoking}
                        disabled={isOfflineOrReadOnly || anyMutating}
                        onPress={() => confirmRevokeLink('note', link.id)}
                      />
                    </View>
                  ) : null}
                </View>
              );
            })
          )}

          {wikiAllowed && wikiSupported ? (
            <View style={{ gap: 10 }}>
              <SectionHeading>
                {t('teamwork.share.wikiLinksHeading', { count: String(wikiLinks.length) })}
              </SectionHeading>
              {wikiLinks.length === 0 && !loading ? (
                <Body tone="muted">{t('teamwork.share.wikiLinksEmpty')}</Body>
              ) : (
                wikiLinks.map((link) => {
                  const state = deriveShareLinkState(link);
                  const isRevoking = revokingLinkId === link.id;
                  return (
                    <View
                      key={`wiki-link:${link.id}`}
                      style={[
                        styles.card,
                        { backgroundColor: palette.surface, borderColor: palette.border },
                      ]}
                    >
                      <View style={styles.row}>
                        <Badge label={linkStateLabel(state)} tone={linkStateTone(state)} />
                        <Text style={[styles.meta, { color: palette.muted, flex: 1 }]}>
                          {link.expiresAt
                            ? t('teamwork.share.expiresAt', {
                                time: formatDateTimeShort(link.expiresAt, locale),
                              })
                            : t('teamwork.share.noExpiry')}
                        </Text>
                      </View>
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('teamwork.share.createdAt', {
                          time: formatDateTimeShort(link.createdAt, locale),
                        })}
                      </Text>
                      {state !== 'revoked' ? (
                        <View style={styles.actionsRow}>
                          <DangerButton
                            label={
                              isRevoking
                                ? t('teamwork.share.revoking')
                                : t('teamwork.share.revokeButton')
                            }
                            busy={isRevoking}
                            disabled={isOfflineOrReadOnly || anyMutating}
                            onPress={() => confirmRevokeLink('wiki', link.id)}
                          />
                        </View>
                      ) : null}
                    </View>
                  );
                })
              )}
            </View>
          ) : null}
        </View>
      ) : null}
    </ScrollView>
  );
}
