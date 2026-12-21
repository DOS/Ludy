// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Messenger workspace tab: 2-section Channels + Direct messages list, search filter, unread badges,
// and channel thread navigation (issue #11057).

import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import { clientFor, t } from '../../runtime.ts';
import {
  Banner,
  Body,
  SecondaryButton,
  SectionHeading,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import { isAccessRefusalError, type OrgRole } from '../conversations/model.ts';
import { MessengerThreadScreen } from './MessengerThreadScreen.tsx';
import {
  formatMessengerBadgeCount,
  formatMessengerChannelPrefix,
  partitionMessengerChannels,
  totalMessengerUnread,
  type MessengerChannelView,
} from './model.ts';

export interface MessengerInboxScreenProps {
  serverUrl: string;
  orgSlug: string;
  orgName: string;
  role: OrgRole;
  userId: string | null;
  locale: Locale;
  canSwitchOrg: boolean;
  onSwitchOrg: () => void;
  onUnreadCountChange?: (count: number) => void;
  isActiveTab?: boolean;
  isReadOnly?: boolean;
}

export function MessengerInboxScreen(props: MessengerInboxScreenProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    locale,
    onUnreadCountChange,
    isActiveTab = true,
    isReadOnly = false,
  } = props;

  const palette = usePalette();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [searchQuery, setSearchQuery] = useState('');
  const [selectedChannelId, setSelectedChannelId] = useState<string | null>(null);

  // Reset local selection and search whenever tenant or user scope changes.
  useEffect(() => {
    setSelectedChannelId(null);
    setSearchQuery('');
  }, [serverUrl, orgSlug, userId]);

  const channelsQuery = useQuery({
    queryKey: ['messenger', 'channels', serverUrl, orgSlug, userId],
    queryFn: () => client.messenger.channelList({ includeArchived: false, limit: 100 }),
    enabled: Boolean(orgSlug && !isReadOnly),
    staleTime: 20_000,
    refetchInterval: (query) => {
      if (isReadOnly) return false;
      if (query.state.error && isAccessRefusalError(query.state.error)) return false;
      return isActiveTab ? 30_000 : 60_000;
    },
  });

  const allChannels = channelsQuery.data ?? [];

  const unreadTotal = useMemo(() => totalMessengerUnread(allChannels), [allChannels]);
  useEffect(() => {
    onUnreadCountChange?.(channelsQuery.isError ? 0 : unreadTotal);
  }, [unreadTotal, channelsQuery.isError, onUnreadCountChange]);

  const partitioned = useMemo(
    () => partitionMessengerChannels(allChannels, searchQuery),
    [allChannels, searchQuery],
  );

  const selectedChannel = useMemo(
    () => (selectedChannelId ? allChannels.find((ch) => ch.id === selectedChannelId) ?? null : null),
    [allChannels, selectedChannelId],
  );

  if (selectedChannel) {
    return (
      <MessengerThreadScreen
        serverUrl={serverUrl}
        orgSlug={orgSlug}
        userId={userId}
        locale={locale}
        channel={selectedChannel}
        isActiveTab={isActiveTab}
        isReadOnly={isReadOnly}
        onBack={() => setSelectedChannelId(null)}
      />
    );
  }

  function renderChannelRow(channel: MessengerChannelView) {
    const prefix = formatMessengerChannelPrefix(channel);
    const hasUnread = channel.unreadCount > 0;
    const unreadA11y = t('messenger.unreadBadgeA11y', { count: String(channel.unreadCount) });
    const rowA11y = hasUnread
      ? t('messenger.channelRowA11y', { name: channel.name, unread: unreadA11y })
      : t('messenger.channelRowReadA11y', { name: channel.name });

    return (
      <Pressable
        key={channel.id}
        accessibilityRole="button"
        accessibilityLabel={rowA11y}
        onPress={() => setSelectedChannelId(channel.id)}
        style={{
          minHeight: 48,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: palette.border,
          backgroundColor: palette.background,
          paddingHorizontal: 14,
          paddingVertical: 10,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
        }}
      >
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '700' }]}>{prefix}</Text>
          <View style={{ flex: 1 }}>
            <Text
              numberOfLines={1}
              style={[
                styles.body,
                {
                  color: palette.text,
                  fontWeight: hasUnread ? '700' : '500',
                },
              ]}
            >
              {channel.name}
            </Text>
            {channel.description.trim().length > 0 ? (
              <Text numberOfLines={1} style={[styles.meta, { color: palette.muted }]}>
                {channel.description}
              </Text>
            ) : null}
          </View>
        </View>

        {hasUnread ? (
          <View
            accessibilityLabel={unreadA11y}
            style={{
              minWidth: 26,
              height: 24,
              borderRadius: 12,
              paddingHorizontal: 7,
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: palette.primary,
            }}
          >
            <Text style={{ fontSize: 12, fontWeight: '700', color: palette.primaryText }}>
              {formatMessengerBadgeCount(channel.unreadCount)}
            </Text>
          </View>
        ) : null}
      </Pressable>
    );
  }

  return (
    <ScrollView
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl
          refreshing={channelsQuery.isRefetching}
          onRefresh={() => void channelsQuery.refetch()}
          enabled={!isReadOnly}
        />
      }
    >
      <View style={styles.row}>
        <View style={{ flex: 1 }}>
          <Title>{t('messenger.title')}</Title>
          <Body tone="muted">{t('messenger.subtitle')}</Body>
        </View>
        <SecondaryButton
          label={t('messenger.refresh')}
          disabled={isReadOnly || channelsQuery.isRefetching}
          onPress={() => void channelsQuery.refetch()}
        />
      </View>

      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <TextInput
          accessibilityLabel={t('messenger.searchA11y')}
          value={searchQuery}
          onChangeText={setSearchQuery}
          placeholder={t('messenger.searchPlaceholder')}
          placeholderTextColor={palette.muted}
          autoCapitalize="none"
          autoCorrect={false}
          style={[
            styles.input,
            {
              flex: 1,
              borderColor: palette.border,
              color: palette.text,
              backgroundColor: palette.surface,
            },
          ]}
        />
        {searchQuery.length > 0 ? (
          <SecondaryButton
            label={t('messenger.searchClear')}
            onPress={() => setSearchQuery('')}
          />
        ) : null}
      </View>

      {isReadOnly ? (
        <Banner tone="warn">
          <Body tone="warning">{t('messenger.readOnly')}</Body>
        </Banner>
      ) : channelsQuery.isPending ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <ActivityIndicator accessibilityLabel={t('messenger.loading')} />
          <Body tone="muted">{t('messenger.loading')}</Body>
        </View>
      ) : channelsQuery.isError ? (
        <Banner tone="danger">
          <Body tone="danger">{t('messenger.loadError')}</Body>
          <SecondaryButton label={t('messenger.refresh')} onPress={() => void channelsQuery.refetch()} />
        </Banner>
      ) : (
        <View style={{ gap: 14 }}>
          <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
            <SectionHeading>{t('messenger.section.channels')}</SectionHeading>
            {partitioned.channels.length === 0 ? (
              <Body tone="muted">{t('messenger.empty.channels')}</Body>
            ) : (
              <View style={{ gap: 8 }}>{partitioned.channels.map(renderChannelRow)}</View>
            )}
          </View>

          <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
            <SectionHeading>{t('messenger.section.dms')}</SectionHeading>
            {partitioned.dms.length === 0 ? (
              <Body tone="muted">{t('messenger.empty.dms')}</Body>
            ) : (
              <View style={{ gap: 8 }}>{partitioned.dms.map(renderChannelRow)}</View>
            )}
          </View>

          {partitioned.objectThreads.length > 0 ? (
            <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
              <SectionHeading>{t('messenger.section.objectThreads')}</SectionHeading>
              <View style={{ gap: 8 }}>{partitioned.objectThreads.map(renderChannelRow)}</View>
            </View>
          ) : null}
        </View>
      )}
    </ScrollView>
  );
}
