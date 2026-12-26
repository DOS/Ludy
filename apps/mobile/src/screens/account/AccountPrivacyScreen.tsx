// SPDX-License-Identifier: AGPL-3.0-only
// In-app Account & Privacy screen (issue #5660): identity & app metadata, device-token explanation,
// immediate device disconnect + local wipe, Apple 5.1.1(v) & Google Play data deletion guidance, and legal links.

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { resolveWebAppOrigin } from '../../config.ts';
import { externalBrowser } from '../../platform/browser.ts';
import {
  SERVER_POLICY,
  activeRecordingStore,
  approvalsCache,
  captureController,
  contactsCache,
  conversationsCache,
  dealsCache,
  meetingRecordingController,
  meetingsCache,
  session,
  t,
  teamworkBriefCache,
  teamworkBoqCache,
  teamworkCache,
  teamworkCaptureQueue,
  teamworkMaterialsQueue,
  teamworkPunchHandoverQueue,
  teamworkEquipmentQueue,
  teamworkDrawingsCache,
  teamworkDrawingsQueue,
  teamworkEodCache,
  teamworkFieldOpsCache,
  teamworkProofsCache,
  teamworkSiteLogPhotoController,
  teamworkSiteLogsCache,
  teamworkSnagsWarrantyCache,
  teamworkManagerApprovalsCache,
  teamworkPhotoController,
  teamworkProjectsCache,
  teamworkSopCache,
  teamworkTimeQueue,
} from '../../runtime.ts';
import { deviceAudioRecorder } from '../../platform/audio-recorder.ts';
import {
  Badge,
  Banner,
  Body,
  DangerButton,
  LinkButton,
  SecondaryButton,
  SectionHeading,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { OrgDetail } from '../approvals/model.ts';
import { clearDeploymentAiCache } from '../conversations/model.ts';
import {
  sharedMaterialReceiptsIdempotencyStore,
  watchMaterialReceiptsQueuePendingCount,
} from '../teamwork/materials-model.ts';
import {
  sharedPunchHandoverIdempotencyStore,
  watchPunchHandoverQueuePendingCount,
} from '../teamwork/punch-handover-model.ts';
import {
  sharedEquipmentIdempotencyStore,
  watchEquipmentQueuePendingCount,
} from '../teamwork/equipment-model.ts';
import {
  sharedDrawingsIdempotencyStore,
  watchDrawingsQueuePendingCount,
} from '../teamwork/drawings-model.ts';
import { watchSiteLogPhotoQueuePendingCount } from '../teamwork/site-log-photo-queue.ts';
import {
  buildAccountWebUrl,
  canManagePersonalData,
  disconnectDeviceAndWipe,
  formatSafeServerHost,
  resolveAppVersion,
  resolveSafeLegalLink,
  roleLabelKey,
  type AccountWebTarget,
  type LegalLinkKind,
} from './model.ts';

export interface AccountPrivacyScreenProps {
  serverUrl: string;
  orgSlug: string | null;
  orgName: string | null;
  role: OrgDetail['role'] | null;
  userDisplayName: string | null;
  userEmail: string | null;
  userId: string | null;
  isReadOnly?: boolean;
  pendingCaptureCount?: number;
  pendingSiteLogPhotoCount?: number;
  pendingMaterialReceiptsCount?: number;
  pendingPunchHandoverCount?: number;
  pendingEquipmentCount?: number;
  pendingDrawingsCount?: number;
  appVersion?: string;
  canSwitchOrg?: boolean;
  onSwitchOrg?: () => void;
  onBack: () => void;
  onDisconnect?: () => Promise<void>;
  externalWeb?: { openWeb(url: string, allowedOrigin: string): Promise<boolean> };
}

export function AccountPrivacyScreen(props: AccountPrivacyScreenProps) {
  const {
    serverUrl,
    orgSlug,
    orgName,
    role,
    userDisplayName,
    userEmail,
    userId,
    isReadOnly = false,
    pendingCaptureCount = 0,
    canSwitchOrg = false,
    onSwitchOrg,
    onBack,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const browser = props.externalWeb ?? externalBrowser;

  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [erasureExpanded, setErasureExpanded] = useState(false);
  const [webError, setWebError] = useState<string | null>(null);
  const [loadedPendingSiteLogPhotoCount, setLoadedPendingSiteLogPhotoCount] = useState(0);
  const [loadedPendingMaterialReceiptsCount, setLoadedPendingMaterialReceiptsCount] = useState(0);
  const [loadedPendingPunchHandoverCount, setLoadedPendingPunchHandoverCount] = useState(0);
  const [loadedPendingEquipmentCount, setLoadedPendingEquipmentCount] = useState(0);
  const [loadedPendingDrawingsCount, setLoadedPendingDrawingsCount] = useState(0);

  useEffect(() => {
    if (props.pendingSiteLogPhotoCount !== undefined) {
      setLoadedPendingSiteLogPhotoCount(props.pendingSiteLogPhotoCount);
      return;
    }
    if (!orgSlug || !userId) {
      setLoadedPendingSiteLogPhotoCount(0);
      return;
    }
    return watchSiteLogPhotoQueuePendingCount(
      teamworkSiteLogPhotoController,
      { serverUrl, orgSlug, userId },
      setLoadedPendingSiteLogPhotoCount,
    );
  }, [props.pendingSiteLogPhotoCount, serverUrl, orgSlug, userId]);

  useEffect(() => {
    if (props.pendingMaterialReceiptsCount !== undefined) {
      setLoadedPendingMaterialReceiptsCount(props.pendingMaterialReceiptsCount);
      return;
    }
    if (!orgSlug || !userId) {
      setLoadedPendingMaterialReceiptsCount(0);
      return;
    }
    return watchMaterialReceiptsQueuePendingCount(
      teamworkMaterialsQueue,
      { serverUrl, orgSlug, userId },
      setLoadedPendingMaterialReceiptsCount,
    );
  }, [props.pendingMaterialReceiptsCount, serverUrl, orgSlug, userId]);

  useEffect(() => {
    if (props.pendingPunchHandoverCount !== undefined) {
      setLoadedPendingPunchHandoverCount(props.pendingPunchHandoverCount);
      return;
    }
    if (!orgSlug || !userId) {
      setLoadedPendingPunchHandoverCount(0);
      return;
    }
    return watchPunchHandoverQueuePendingCount(
      teamworkPunchHandoverQueue,
      { serverUrl, orgSlug, userId },
      setLoadedPendingPunchHandoverCount,
    );
  }, [props.pendingPunchHandoverCount, serverUrl, orgSlug, userId]);

  useEffect(() => {
    if (props.pendingEquipmentCount !== undefined) {
      setLoadedPendingEquipmentCount(props.pendingEquipmentCount);
      return;
    }
    if (!orgSlug || !userId) {
      setLoadedPendingEquipmentCount(0);
      return;
    }
    return watchEquipmentQueuePendingCount(
      teamworkEquipmentQueue,
      { serverUrl, orgSlug, userId },
      setLoadedPendingEquipmentCount,
    );
  }, [props.pendingEquipmentCount, serverUrl, orgSlug, userId]);

  useEffect(() => {
    if (props.pendingDrawingsCount !== undefined) {
      setLoadedPendingDrawingsCount(props.pendingDrawingsCount);
      return;
    }
    if (!orgSlug || !userId) {
      setLoadedPendingDrawingsCount(0);
      return;
    }
    return watchDrawingsQueuePendingCount(
      teamworkDrawingsQueue,
      { serverUrl, orgSlug, userId },
      setLoadedPendingDrawingsCount,
    );
  }, [props.pendingDrawingsCount, serverUrl, orgSlug, userId]);

  const effectivePendingSiteLogPhotoCount =
    props.pendingSiteLogPhotoCount ?? loadedPendingSiteLogPhotoCount;
  const effectivePendingMaterialReceiptsCount =
    props.pendingMaterialReceiptsCount ?? loadedPendingMaterialReceiptsCount;
  const effectivePendingPunchHandoverCount =
    props.pendingPunchHandoverCount ?? loadedPendingPunchHandoverCount;
  const effectivePendingEquipmentCount =
    props.pendingEquipmentCount ?? loadedPendingEquipmentCount;
  const effectivePendingDrawingsCount =
    props.pendingDrawingsCount ?? loadedPendingDrawingsCount;

  const safeServerOrigin = formatSafeServerHost(serverUrl);
  const webOrigin = resolveWebAppOrigin(serverUrl);
  const appVersion = resolveAppVersion(props.appVersion);
  const identityLabel = userDisplayName?.trim() || userEmail?.trim() || userId?.trim() || t('account.userUnknown');
  const orgLabel = orgName?.trim() || orgSlug?.trim() || t('account.orgNone');
  const isOwner = role === 'owner';
  const canOpenPersonalData = canManagePersonalData(role);

  async function openPortalTarget(target: AccountWebTarget) {
    setWebError(null);
    const url = buildAccountWebUrl(serverUrl, orgSlug, target, SERVER_POLICY);
    if (!webOrigin || !url) {
      setWebError(t('account.webError'));
      return;
    }
    const opened = await browser.openWeb(url, webOrigin).catch(() => false);
    if (!opened) {
      setWebError(t('account.webError'));
    }
  }

  async function openLegal(kind: LegalLinkKind) {
    setWebError(null);
    const legal = resolveSafeLegalLink(kind);
    if (!legal) {
      setWebError(t('account.webError'));
      return;
    }
    const opened = await browser.openWeb(legal.url, legal.allowedOrigin).catch(() => false);
    if (!opened) {
      setWebError(t('account.webError'));
    }
  }

  async function handleDisconnect() {
    if (disconnecting) return;
    setDisconnecting(true);
    try {
      if (props.onDisconnect) {
        await props.onDisconnect();
      } else {
        await disconnectDeviceAndWipe({
          signOut: async () => {
            activeRecordingStore.clear();
            await deviceAudioRecorder.dispose();
            await session.signOut();
          },
          clearQueryCache: () => qc.clear(),
          clearApprovalsCache: () => approvalsCache.clear(),
          clearContactsCache: () => contactsCache.clear(),
          clearConversationsCache: () => conversationsCache.clear(),
          clearDealsCache: () => dealsCache.clear(),
          clearMeetingsCache: () => meetingsCache.clear(),
          clearMeetingRecordingQueue: () => meetingRecordingController.clearAll(),
          clearCaptureQueue: () => captureController.clearAll(),
          clearTeamworkCache: () => teamworkCache.clear(),
          clearTeamworkBriefCache: () => teamworkBriefCache.clear(),
          clearTeamworkEodCache: () => teamworkEodCache.clear(),
          clearTeamworkProjectsCache: () => teamworkProjectsCache.clear(),
          clearTeamworkBoqCache: () => teamworkBoqCache.clear(),
          clearTeamworkFieldOpsCache: () => teamworkFieldOpsCache.clear(),
          clearTeamworkSnagsWarrantyCache: () => teamworkSnagsWarrantyCache.clear(),
          clearTeamworkProofsCache: () => teamworkProofsCache.clear(),
          clearTeamworkSiteLogsCache: () => teamworkSiteLogsCache.clear(),
          clearTeamworkManagerApprovalsCache: () => teamworkManagerApprovalsCache.clear(),
          clearTeamworkSopCache: () => teamworkSopCache.clear(),
          clearTeamworkCaptureQueue: () => teamworkCaptureQueue.clear(),
          clearTeamworkMaterialsQueue: async () => {
            sharedMaterialReceiptsIdempotencyStore.clearAll();
            await teamworkMaterialsQueue.clear();
          },
          clearTeamworkPunchHandoverQueue: async () => {
            sharedPunchHandoverIdempotencyStore.clearAll();
            await teamworkPunchHandoverQueue.clear();
          },
          clearTeamworkEquipmentQueue: async () => {
            sharedEquipmentIdempotencyStore.clearAll();
            await teamworkEquipmentQueue.clear();
          },
          clearTeamworkDrawingsCache: () => teamworkDrawingsCache.clear(),
          clearTeamworkDrawingsQueue: async () => {
            sharedDrawingsIdempotencyStore.clearAll();
            await teamworkDrawingsQueue.clear();
          },
          clearTeamworkPhotoQueue: () => teamworkPhotoController.clearAll(),
          clearTeamworkSiteLogPhotoQueue: () => teamworkSiteLogPhotoController.clearAll(),
          clearTeamworkTimeQueue: () => teamworkTimeQueue.clear(),
          clearDeploymentAi: () => clearDeploymentAiCache(),
        });
      }
    } finally {
      setDisconnecting(false);
    }
  }

  return (
    <ScrollView
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
    >
      <View style={styles.row}>
        <SecondaryButton
          label={t('account.back')}
          accessibilityLabel={t('account.back')}
          onPress={onBack}
        />
      </View>

      <Title>{t('account.title')}</Title>
      <Body tone="muted">{t('account.subtitle')}</Body>

      {webError ? (
        <Banner tone="danger">
          <Body tone="danger">{webError}</Body>
        </Banner>
      ) : null}

      <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
        <SectionHeading>{t('account.identityHeading')}</SectionHeading>

        <View style={{ gap: 2 }}>
          <Text style={[styles.meta, { color: palette.muted }]}>{t('account.userLabel')}</Text>
          <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>{identityLabel}</Text>
          {userEmail && userEmail !== identityLabel ? (
            <Text style={[styles.meta, { color: palette.muted }]}>{`${t('account.emailLabel')}: ${userEmail}`}</Text>
          ) : null}
        </View>

        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.muted }]}>{t('account.orgLabel')}</Text>
          <View style={styles.row}>
            <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>{orgLabel}</Text>
            {role ? <Badge label={`${t('account.roleLabel')}: ${t(roleLabelKey(role))}`} tone="info" /> : null}
          </View>
          {canSwitchOrg && onSwitchOrg ? (
            <LinkButton
              label={t('account.switchOrg')}
              onPress={() => {
                onBack();
                onSwitchOrg();
              }}
            />
          ) : null}
        </View>

        <View style={{ gap: 2 }}>
          <Text style={[styles.meta, { color: palette.muted }]}>{t('account.serverLabel')}</Text>
          <Text style={[styles.meta, { color: palette.text }]}>{safeServerOrigin ?? '-'}</Text>
        </View>

        <View style={{ gap: 2 }}>
          <Text style={[styles.meta, { color: palette.muted }]}>{t('account.versionLabel')}</Text>
          <Text style={[styles.meta, { color: palette.text }]}>{appVersion}</Text>
        </View>
      </View>

      <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
        <SectionHeading>{t('account.securityHeading')}</SectionHeading>
        <Body>{t('account.securityBody')}</Body>
        <SecondaryButton
          label={t('account.securityOpenSessions')}
          disabled={isReadOnly || !webOrigin}
          onPress={() => void openPortalTarget('security-sessions')}
        />
      </View>

      <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
        <SectionHeading>{t('account.disconnectHeading')}</SectionHeading>
        <Body>{t('account.disconnectBody')}</Body>
        {pendingCaptureCount > 0 ? (
          <Banner tone="warn">
            <Body tone="warning">{t('account.disconnectPendingWarning', { count: String(pendingCaptureCount) })}</Body>
          </Banner>
        ) : null}
        {effectivePendingSiteLogPhotoCount > 0 ? (
          <Banner tone="warn">
            <Body tone="warning">
              {t('teamwork.siteLogs.queue.disconnectWarning', {
                count: String(effectivePendingSiteLogPhotoCount),
              })}
            </Body>
          </Banner>
        ) : null}
        {effectivePendingMaterialReceiptsCount > 0 ? (
          <Banner tone="warn">
            <Body tone="warning">
              {t('teamwork.materials.queue.disconnectWarning', {
                count: String(effectivePendingMaterialReceiptsCount),
              })}
            </Body>
          </Banner>
        ) : null}
        {effectivePendingPunchHandoverCount > 0 ? (
          <Banner tone="warn">
            <Body tone="warning">
              {t('teamwork.punchHandover.queue.disconnectWarning', {
                count: String(effectivePendingPunchHandoverCount),
              })}
            </Body>
          </Banner>
        ) : null}
        {effectivePendingEquipmentCount > 0 ? (
          <Banner tone="warn">
            <Body tone="warning">
              {t('teamwork.equipment.queue.disconnectWarning', {
                count: String(effectivePendingEquipmentCount),
              })}
            </Body>
          </Banner>
        ) : null}
        {effectivePendingDrawingsCount > 0 ? (
          <Banner tone="warn">
            <Body tone="warning">
              {t('teamwork.drawings.account.disconnectWarn', {
                count: String(effectivePendingDrawingsCount),
              })}
            </Body>
          </Banner>
        ) : null}
        {confirmDisconnect ? (
          <Banner tone="danger">
            <Text style={[styles.cardTitle, { color: palette.danger }]}>{t('account.disconnectConfirmTitle')}</Text>
            <Body>{t('account.disconnectConfirmBody')}</Body>
            <View style={styles.actionsRow}>
              <DangerButton
                label={disconnecting ? t('account.disconnectWorking') : t('account.disconnectConfirmAction')}
                busy={disconnecting}
                onPress={() => void handleDisconnect()}
              />
              <SecondaryButton
                label={t('account.disconnectCancel')}
                disabled={disconnecting}
                onPress={() => setConfirmDisconnect(false)}
              />
            </View>
          </Banner>
        ) : (
          <SecondaryButton
            label={t('account.disconnectButton')}
            onPress={() => setConfirmDisconnect(true)}
          />
        )}
      </View>

      <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
        <SectionHeading>{t('account.erasureHeading')}</SectionHeading>
        <Body>{t('account.erasureIntro')}</Body>
        <SecondaryButton
          label={erasureExpanded ? t('account.erasureToggleHide') : t('account.erasureToggleOpen')}
          expanded={erasureExpanded}
          onPress={() => setErasureExpanded((prev) => !prev)}
        />
        {erasureExpanded ? (
          <View style={{ gap: 10, paddingTop: 4 }}>
            <Body>{t('account.erasurePersonalDataNote')}</Body>
            <Body>{t('account.erasureOrgNote')}</Body>
            <Banner tone="warn">
              <Body tone="warning">{t('account.erasureKeepLegal')}</Body>
            </Banner>
            {isReadOnly ? (
              <Body tone="muted">{t('account.erasureOfflineHint')}</Body>
            ) : null}
            {canOpenPersonalData ? (
              <SecondaryButton
                label={t('account.erasureOpenPersonalData')}
                disabled={isReadOnly || !webOrigin}
                onPress={() => void openPortalTarget('personal-data')}
              />
            ) : (
              <Body tone="muted">{t('account.erasureAdminOnlyHint')}</Body>
            )}
            {orgSlug ? (
              isOwner ? (
                <SecondaryButton
                  label={t('account.erasureOpenOrg')}
                  disabled={isReadOnly || !webOrigin}
                  onPress={() => void openPortalTarget('org-offboarding')}
                />
              ) : (
                <Body tone="muted">{t('account.erasureOwnerHint')}</Body>
              )
            ) : null}
          </View>
        ) : null}
      </View>

      <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
        <SectionHeading>{t('account.legalHeading')}</SectionHeading>
        <LinkButton label={t('account.legalPrivacy')} onPress={() => void openLegal('privacy')} />
        <LinkButton label={t('account.legalHome')} onPress={() => void openLegal('home')} />
      </View>
    </ScrollView>
  );
}
