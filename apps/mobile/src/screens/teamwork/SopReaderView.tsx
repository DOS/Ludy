// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Org SOP & Pinned Notes list, safe pure React Native Markdown reader,
// and 1-tap SOP read-receipt confirmation view (issue #10696).

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  Text,
  View,
} from 'react-native';
import { t } from '../../runtime.ts';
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
import { formatDateShort, formatDateTimeShort, type Locale } from '../approvals/format.ts';
import type { TeamworkFeedbackBanner } from './MyWorkMobileView.tsx';
import {
  parseMarkdownBlocksWithStatus,
  type MarkdownBlock,
} from './markdown-blocks.ts';
import type {
  CachedSopDocument,
  CachedSopListItem,
  CachedTeamworkSopSnapshot,
} from './sop-cache.ts';
import {
  canAcknowledgeSop,
  countSopItemsByFilter,
  filterSopItems,
  isActiveOrgSop,
  sopAckBadgeLabelKey,
  sopAckBadgeTone,
  type SopFilterMode,
} from './sop-model.ts';

export interface SopReaderViewProps {
  locale: Locale;
  snapshot: CachedTeamworkSopSnapshot | null;
  selectedNoteId: string | null;
  selectedDoc: CachedSopDocument | null;
  docLoading: boolean;
  docErrorText: string | null;
  docNeedsMfa?: boolean | undefined;
  verifyingMfa?: boolean | undefined;
  mfaFeedback?: string | null | undefined;
  onVerifyMfa?: (() => void) | undefined;
  acknowledging: boolean;
  ackConflict: boolean;
  refreshing: boolean;
  isOfflineOrReadOnly: boolean;
  feedback: TeamworkFeedbackBanner | null;
  headerActionSlot?: ReactNode | undefined;
  catchupSlot?: ReactNode | undefined;
  onRefresh: () => void;
  onSelectNote: (noteId: string) => void;
  onBackToList: () => void;
  onReloadDoc: () => void;
  onAcknowledgeSop: (doc: CachedSopDocument) => void;
}

export function SopReaderView(props: SopReaderViewProps) {
  const {
    locale,
    snapshot,
    selectedNoteId,
    selectedDoc,
    docLoading,
    docErrorText,
    docNeedsMfa = false,
    verifyingMfa = false,
    mfaFeedback = null,
    onVerifyMfa,
    acknowledging,
    ackConflict,
    refreshing,
    isOfflineOrReadOnly,
    feedback,
    headerActionSlot,
    catchupSlot,
    onRefresh,
    onSelectNote,
    onBackToList,
    onReloadDoc,
    onAcknowledgeSop,
  } = props;
  const palette = usePalette();
  const [filter, setFilter] = useState<SopFilterMode>('sop');
  const userChoseFilterRef = useRef(false);
  const lastScopeKeyRef = useRef<string | null>(null);

  const scopeKey = snapshot
    ? `${snapshot.serverUrl}|${snapshot.orgId}|${snapshot.userId}`
    : null;
  if (lastScopeKeyRef.current !== scopeKey) {
    lastScopeKeyRef.current = scopeKey;
    userChoseFilterRef.current = false;
  }

  const items = useMemo(() => snapshot?.items ?? [], [snapshot]);
  const cachedDocIds = useMemo(
    () => new Set((snapshot?.docs ?? []).map((doc) => doc.id)),
    [snapshot],
  );
  const counts = useMemo(() => countSopItemsByFilter(items), [items]);
  const visibleItems = useMemo(() => filterSopItems(items, filter), [items, filter]);

  const parsedMarkdown = useMemo(
    () =>
      selectedDoc
        ? parseMarkdownBlocksWithStatus(selectedDoc.body)
        : { blocks: [] as MarkdownBlock[], truncated: false },
    [selectedDoc],
  );
  const parsedBlocks = parsedMarkdown.blocks;

  useEffect(() => {
    if (!userChoseFilterRef.current && filter === 'sop' && counts.sop === 0 && counts.pinned > 0) {
      setFilter('pinned');
    }
  }, [filter, counts.sop, counts.pinned]);

  function renderMarkdownBlock(block: MarkdownBlock, idx: number) {
    switch (block.type) {
      case 'heading1':
        return (
          <Text
            key={`md:${idx}`}
            accessibilityRole="header"
            style={{
              fontSize: 20,
              fontWeight: '700',
              color: palette.text,
              marginTop: idx > 0 ? 8 : 0,
            }}
          >
            {block.text}
          </Text>
        );
      case 'heading2':
        return (
          <Text
            key={`md:${idx}`}
            accessibilityRole="header"
            style={{
              fontSize: 17,
              fontWeight: '700',
              color: palette.text,
              marginTop: idx > 0 ? 6 : 0,
            }}
          >
            {block.text}
          </Text>
        );
      case 'heading3':
        return (
          <Text
            key={`md:${idx}`}
            accessibilityRole="header"
            style={{
              fontSize: 15,
              fontWeight: '600',
              color: palette.text,
              marginTop: idx > 0 ? 4 : 0,
            }}
          >
            {block.text}
          </Text>
        );
      case 'paragraph':
        return (
          <Text key={`md:${idx}`} style={[styles.body, { color: palette.text }]}>
            {block.text}
          </Text>
        );
      case 'bullet':
        return (
          <View
            key={`md:${idx}`}
            style={{
              flexDirection: 'row',
              alignItems: 'flex-start',
              gap: 8,
              paddingLeft: block.depth * 14,
            }}
          >
            <Text style={[styles.body, { color: palette.primary, fontWeight: '700' }]}>-</Text>
            <Text style={[styles.body, { color: palette.text, flex: 1 }]}>{block.text}</Text>
          </View>
        );
      case 'numbered':
        return (
          <View
            key={`md:${idx}`}
            style={{
              flexDirection: 'row',
              alignItems: 'flex-start',
              gap: 8,
            }}
          >
            <Text style={[styles.body, { color: palette.primary, fontWeight: '600' }]}>
              {`${block.index}.`}
            </Text>
            <Text style={[styles.body, { color: palette.text, flex: 1 }]}>{block.text}</Text>
          </View>
        );
      case 'checklist':
        return (
          <View
            key={`md:${idx}`}
            style={{
              flexDirection: 'row',
              alignItems: 'flex-start',
              gap: 8,
            }}
          >
            <Text
              style={[
                styles.meta,
                {
                  color: block.checked ? palette.success : palette.muted,
                  fontWeight: '700',
                  marginTop: 2,
                },
              ]}
            >
              {block.checked ? '[x]' : '[ ]'}
            </Text>
            <Text style={[styles.body, { color: palette.text, flex: 1 }]}>{block.text}</Text>
          </View>
        );
      case 'quote':
        return (
          <View
            key={`md:${idx}`}
            style={{
              borderLeftWidth: 3,
              borderLeftColor: palette.primary,
              paddingLeft: 10,
              paddingVertical: 4,
              backgroundColor: palette.background,
              borderRadius: 4,
            }}
          >
            <Text style={[styles.body, { color: palette.muted }]}>{block.text}</Text>
          </View>
        );
      case 'code':
        return (
          <View
            key={`md:${idx}`}
            style={{
              borderWidth: 1,
              borderColor: palette.border,
              borderRadius: 8,
              padding: 10,
              gap: 4,
              backgroundColor: palette.background,
            }}
          >
            {block.language ? (
              <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                {block.language}
              </Text>
            ) : null}
            <Text style={[styles.meta, { color: palette.text }]}>{block.text}</Text>
          </View>
        );
      case 'divider':
        return <View key={`md:${idx}`} style={[styles.divider, { backgroundColor: palette.border }]} />;
    }
  }

  function renderListItemCard(item: CachedSopListItem) {
    const activeSop = isActiveOrgSop(item);
    const ackKey = activeSop ? sopAckBadgeLabelKey(item.myAckStatus) : null;
    const isCached = cachedDocIds.has(item.id);
    const needsAttention = canAcknowledgeSop(item) || item.reviewOverdue;

    return (
      <View
        key={item.id}
        style={[
          styles.card,
          {
            backgroundColor: palette.surface,
            borderColor: item.reviewOverdue
              ? palette.danger
              : needsAttention
                ? palette.warning
                : palette.border,
          },
        ]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('teamwork.sop.openDocA11y', { title: item.title })}
          onPress={() => onSelectNote(item.id)}
          style={{ minHeight: 48, gap: 8 }}
        >
          <Text style={[styles.cardTitle, { color: palette.text }]}>{item.title}</Text>

          <View style={styles.actionsRow}>
            {activeSop ? <Badge label={t('teamwork.sop.badge.sop')} tone="info" /> : null}
            {item.pinned ? <Badge label={t('teamwork.sop.badge.pinned')} tone="info" /> : null}
            <Badge
              label={t('teamwork.sop.badge.revision', { revision: String(item.revision) })}
              tone="info"
            />
            {ackKey ? (
              <Badge label={t(ackKey)} tone={sopAckBadgeTone(item.myAckStatus)} />
            ) : null}
            {item.reviewOverdue ? (
              <Badge label={t('teamwork.sop.badge.reviewOverdue')} tone="danger" />
            ) : null}
            {item.tainted ? <Badge label={t('teamwork.sop.badge.tainted')} tone="warn" /> : null}
            {isCached ? (
              <Badge label={t('teamwork.sop.badge.cachedOffline')} tone="info" />
            ) : null}
          </View>

          <View style={{ gap: 4 }}>
            {activeSop && item.ackTotalMembers > 0 ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.sop.meta.ackProgress', {
                  current: String(item.ackCurrentCount),
                  total: String(item.ackTotalMembers),
                })}
              </Text>
            ) : null}
            {item.reviewDueOn ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.sop.meta.reviewDue', {
                  date: formatDateShort(item.reviewDueOn, locale),
                })}
              </Text>
            ) : null}
            {item.updatedAt ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.sop.meta.updatedAt', {
                  time: formatDateTimeShort(item.updatedAt, locale),
                })}
              </Text>
            ) : null}
          </View>
        </Pressable>
      </View>
    );
  }

  if (selectedNoteId) {
    const activeSop = selectedDoc ? isActiveOrgSop(selectedDoc) : false;
    const ackKey = selectedDoc && activeSop ? sopAckBadgeLabelKey(selectedDoc.myAckStatus) : null;
    const showAckButton = selectedDoc ? canAcknowledgeSop(selectedDoc) : false;
    const listItem = selectedDoc ? (items.find((item) => item.id === selectedDoc.id) ?? null) : null;
    const hasNewerRevisionOnServer = Boolean(
      selectedDoc && listItem && listItem.revision > selectedDoc.revision,
    );
    const isContentTruncated = Boolean(
      selectedDoc && (selectedDoc.bodyTruncated || parsedMarkdown.truncated),
    );
    const showRevisionReloadBanner = ackConflict || hasNewerRevisionOnServer;

    return (
      <ScrollView
        style={styles.scrollContainer}
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onReloadDoc}
            tintColor={palette.primary}
          />
        }
      >
        <View style={styles.row}>
          <SecondaryButton label={t('teamwork.sop.backToList')} onPress={onBackToList} />
        </View>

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

        {showRevisionReloadBanner ? (
          <Banner tone="warn">
            <Body tone="warning">{t('teamwork.sop.ack.conflict')}</Body>
            <PrimaryButton
              label={t('teamwork.sop.ack.reloadButton')}
              disabled={isOfflineOrReadOnly || docLoading}
              busy={docLoading}
              onPress={onReloadDoc}
            />
          </Banner>
        ) : null}

        {isOfflineOrReadOnly ? (
          <Banner tone="warn">
            <Body tone="warning">
              {selectedDoc
                ? t('teamwork.sop.offlineBanner', {
                    time: formatDateTimeShort(selectedDoc.lastReadAt, locale),
                  })
                : t('teamwork.sop.offlineDocNoCache')}
            </Body>
          </Banner>
        ) : null}

        {docLoading && !selectedDoc ? (
          <View style={{ alignItems: 'center', paddingVertical: 24, gap: 8 }}>
            <ActivityIndicator accessibilityLabel={t('teamwork.sop.loadingDoc')} />
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.sop.loadingDoc')}
            </Text>
          </View>
        ) : docErrorText && !selectedDoc ? (
          <Banner tone="danger">
            <Body tone="danger">{docErrorText}</Body>
            {docNeedsMfa && mfaFeedback ? <Body tone="warning">{mfaFeedback}</Body> : null}
            {docNeedsMfa && onVerifyMfa ? (
              <PrimaryButton
                label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                busy={verifyingMfa}
                onPress={onVerifyMfa}
              />
            ) : !isOfflineOrReadOnly ? (
              <PrimaryButton label={t('teamwork.refresh')} onPress={onReloadDoc} />
            ) : null}
          </Banner>
        ) : selectedDoc ? (
          <>
            {docLoading ? (
              <View style={styles.row}>
                <ActivityIndicator accessibilityLabel={t('teamwork.sop.loadingDoc')} />
                <Text style={[styles.meta, { color: palette.muted, flex: 1 }]}>
                  {t('teamwork.sop.loadingDoc')}
                </Text>
              </View>
            ) : null}

            {docErrorText ? (
              <Banner tone={docNeedsMfa ? 'danger' : 'warn'}>
                <Body tone={docNeedsMfa ? 'danger' : 'warning'}>{docErrorText}</Body>
                {docNeedsMfa && mfaFeedback ? <Body tone="warning">{mfaFeedback}</Body> : null}
                {docNeedsMfa && onVerifyMfa ? (
                  <PrimaryButton
                    label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                    busy={verifyingMfa}
                    onPress={onVerifyMfa}
                  />
                ) : null}
              </Banner>
            ) : null}

            <View
              style={[
                styles.card,
                { backgroundColor: palette.surface, borderColor: palette.border },
              ]}
            >
              <SectionHeading>{selectedDoc.title}</SectionHeading>

              <View style={styles.actionsRow}>
                {activeSop ? <Badge label={t('teamwork.sop.badge.sop')} tone="info" /> : null}
                {selectedDoc.pinned ? (
                  <Badge label={t('teamwork.sop.badge.pinned')} tone="info" />
                ) : null}
                <Badge
                  label={t('teamwork.sop.badge.revision', {
                    revision: String(selectedDoc.revision),
                  })}
                  tone="info"
                />
                {ackKey ? (
                  <Badge label={t(ackKey)} tone={sopAckBadgeTone(selectedDoc.myAckStatus)} />
                ) : null}
                {selectedDoc.reviewOverdue ? (
                  <Badge label={t('teamwork.sop.badge.reviewOverdue')} tone="danger" />
                ) : null}
                {selectedDoc.tainted ? (
                  <Badge label={t('teamwork.sop.badge.tainted')} tone="warn" />
                ) : null}
              </View>

              <View style={{ gap: 4 }}>
                {activeSop && selectedDoc.ackTotalMembers > 0 ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.sop.meta.ackProgress', {
                      current: String(selectedDoc.ackCurrentCount),
                      total: String(selectedDoc.ackTotalMembers),
                    })}
                  </Text>
                ) : null}
                {selectedDoc.reviewDueOn ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.sop.meta.reviewDue', {
                      date: formatDateShort(selectedDoc.reviewDueOn, locale),
                    })}
                  </Text>
                ) : null}
                {selectedDoc.verifiedByName ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.sop.meta.verifiedBy', { name: selectedDoc.verifiedByName })}
                  </Text>
                ) : null}
                {selectedDoc.lastEditedByName ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.sop.meta.editedBy', { name: selectedDoc.lastEditedByName })}
                  </Text>
                ) : null}
                {selectedDoc.updatedAt ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.sop.meta.updatedAt', {
                      time: formatDateTimeShort(selectedDoc.updatedAt, locale),
                    })}
                  </Text>
                ) : null}
              </View>

              {headerActionSlot ? <View style={styles.actionsRow}>{headerActionSlot}</View> : null}

              {showAckButton ? (
                <View style={{ gap: 6, paddingTop: 4 }}>
                  <PrimaryButton
                    label={
                      acknowledging
                        ? t('teamwork.sop.ack.submitting')
                        : t('teamwork.sop.ack.button')
                    }
                    accessibilityLabel={t('teamwork.sop.ack.buttonA11y', {
                      revision: String(selectedDoc.revision),
                      title: selectedDoc.title,
                    })}
                    busy={acknowledging}
                    disabled={
                      isOfflineOrReadOnly ||
                      acknowledging ||
                      docLoading ||
                      refreshing ||
                      hasNewerRevisionOnServer ||
                      isContentTruncated
                    }
                    onPress={() => onAcknowledgeSop(selectedDoc)}
                  />
                  {isOfflineOrReadOnly ? (
                    <Text style={[styles.meta, { color: palette.warning }]}>
                      {t('teamwork.sop.ack.offlineBlocked')}
                    </Text>
                  ) : isContentTruncated ? (
                    <Text style={[styles.meta, { color: palette.warning }]}>
                      {t('teamwork.sop.bodyTruncatedHint')}
                    </Text>
                  ) : null}
                </View>
              ) : activeSop && selectedDoc.myAckStatus === 'current' ? (
                <Banner tone="info">
                  <Body tone="normal">
                    {selectedDoc.ackTotalMembers > 0
                      ? t('teamwork.sop.ack.currentSummary', {
                          revision: String(selectedDoc.revision),
                          current: String(selectedDoc.ackCurrentCount),
                          total: String(selectedDoc.ackTotalMembers),
                        })
                      : t('teamwork.sop.ack.success', {
                          revision: String(selectedDoc.revision),
                        })}
                  </Body>
                </Banner>
              ) : null}
            </View>

            {catchupSlot ?? null}

            <View
              style={[
                styles.card,
                { backgroundColor: palette.surface, borderColor: palette.border, gap: 10 },
              ]}
            >
              {parsedBlocks.length === 0 ? (
                <Body tone="muted">{t('teamwork.sop.bodyEmpty')}</Body>
              ) : (
                parsedBlocks.map((block, idx) => renderMarkdownBlock(block, idx))
              )}

              {isContentTruncated ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.sop.bodyTruncatedHint')}
                </Text>
              ) : null}
            </View>

            {!isOfflineOrReadOnly ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.sop.cachedHint', {
                  time: formatDateTimeShort(selectedDoc.lastReadAt, locale),
                })}
              </Text>
            ) : null}
          </>
        ) : null}

        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('teamwork.sop.aiOffHint')}
        </Text>
      </ScrollView>
    );
  }

  const emptyBodyKey =
    filter === 'pinned'
      ? 'teamwork.sop.emptyPinnedBody'
      : filter === 'unacked'
        ? 'teamwork.sop.emptyUnackedBody'
        : 'teamwork.sop.emptySopBody';

  return (
    <ScrollView
      style={styles.scrollContainer}
      contentContainerStyle={styles.scrollContent}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={onRefresh}
          tintColor={palette.primary}
        />
      }
    >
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

      {isOfflineOrReadOnly && snapshot ? (
        <Banner tone="warn">
          <Body tone="warning">
            {t('teamwork.sop.offlineBanner', {
              time: formatDateTimeShort(snapshot.savedAt, locale),
            })}
          </Body>
        </Banner>
      ) : null}

      <View style={styles.actionsRow} accessibilityRole="tablist">
        <ChoiceChip
          accessibilityRole="tab"
          label={t('teamwork.sop.filter.sop', { count: String(counts.sop) })}
          selected={filter === 'sop'}
          onPress={() => {
            userChoseFilterRef.current = true;
            setFilter('sop');
          }}
        />
        <ChoiceChip
          accessibilityRole="tab"
          label={t('teamwork.sop.filter.pinned', { count: String(counts.pinned) })}
          selected={filter === 'pinned'}
          onPress={() => {
            userChoseFilterRef.current = true;
            setFilter('pinned');
          }}
        />
        <ChoiceChip
          accessibilityRole="tab"
          label={t('teamwork.sop.filter.unacked', { count: String(counts.unacked) })}
          selected={filter === 'unacked'}
          onPress={() => {
            userChoseFilterRef.current = true;
            setFilter('unacked');
          }}
        />
      </View>

      {visibleItems.length === 0 ? (
        <View
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.border },
          ]}
        >
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('teamwork.sop.emptyTitle')}
          </Text>
          <Body tone="muted">{t(emptyBodyKey)}</Body>
        </View>
      ) : (
        <View style={{ gap: 10 }}>{visibleItems.map((item) => renderListItemCard(item))}</View>
      )}

      {snapshot && !isOfflineOrReadOnly ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('teamwork.sop.cachedHint', {
            time: formatDateTimeShort(snapshot.savedAt, locale),
          })}
        </Text>
      ) : null}

      <Text style={[styles.meta, { color: palette.muted }]}>{t('teamwork.sop.aiOffHint')}</Text>
    </ScrollView>
  );
}
