// SPDX-License-Identifier: AGPL-3.0-only
// Overdue Action-Item Reminder Composer for MeetingDetailScreen (#9817, Refs #4889, Slice 3y):
// Non-viewer readers on published minutes can select an overdue open item (`meetings.reminder.overdueItems`,
// sensitive read with `staleTime: Infinity`, `refetchOnWindowFocus: false`), preview/edit a Zalo-safe
// (<= 2,000-char) reminder built deterministically with AI off, optionally request Vy greeting/closing polish
// (`meetings.reminder.words`), and copy/share in 1 tap. Never auto-sends.

import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native';
import { createTranslator } from '../../i18n.ts';
import type { SharePort } from '../../platform/share.ts';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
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
import {
  loadMeetingOverdueItems,
  loadMeetingReminderWords,
  type MeetingActionFailureReason,
} from './actions.ts';
import { safeMeetingErrorKey } from './model.ts';
import {
  buildMeetingReminderDraft,
  canViewOverdueReminderCard,
  computeDaysOverdue,
  formatReminderDay,
  REMINDER_MAX_CHARS,
  reminderLateOf,
  sanitizeReminderShareText,
  type ReminderLanguage,
  type ReminderOverdueItem,
  type ReminderOverdueItems,
  type ReminderWords,
  type ReminderWordsAiState,
} from './slice3y-model.ts';

interface OverdueReminderCardProps {
  meetingId: string;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  hasPublishedMinutes: boolean;
  resultsRestricted: boolean;
  locale: Locale;
  aiEnabled: boolean;
  isReadOnly: boolean;
  hasLiveDetail: boolean;
  accessRevoked: boolean;
  sharePort: SharePort;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
};

function wordingStateMessageKey(state: ReminderWordsAiState) {
  if (state === 'used') return 'meetings.detail.reminder.wording.used' as const;
  if (state === 'off') return 'meetings.detail.reminder.wording.off' as const;
  if (state === 'busy') return 'meetings.detail.reminder.wording.busy' as const;
  if (state === 'budget') return 'meetings.detail.reminder.wording.budget' as const;
  return 'meetings.detail.reminder.wording.failed' as const;
}

function lateBadgeKey(late: 'days' | 'week' | 'weeks') {
  if (late === 'days') return 'meetings.detail.reminder.late.days' as const;
  if (late === 'week') return 'meetings.detail.reminder.late.week' as const;
  return 'meetings.detail.reminder.late.weeks' as const;
}

export function OverdueReminderCard(props: OverdueReminderCardProps) {
  const {
    meetingId,
    serverUrl,
    orgSlug,
    userId,
    role,
    hasPublishedMinutes,
    resultsRestricted,
    locale,
    aiEnabled,
    isReadOnly,
    hasLiveDetail,
    accessRevoked,
    sharePort,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;

  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [reminderLang, setReminderLang] = useState<ReminderLanguage>(locale === 'en' ? 'en' : 'vi');
  const [vyWords, setVyWords] = useState<ReminderWords | null>(null);
  const [vyStatusNotice, setVyStatusNotice] = useState<{
    tone: 'info' | 'warn' | 'danger';
    text: string;
  } | null>(null);
  const [vyLoading, setVyLoading] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [shareFeedback, setShareFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);

  const mountedRef = useRef(true);
  const wordsActingRef = useRef(false);
  const wordsSeqRef = useRef(0);
  const scopeRef = useRef(currentScope);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    wordsActingRef.current = false;
    wordsSeqRef.current += 1;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    setSelectedItemId(null);
    setReminderLang(locale === 'en' ? 'en' : 'vi');
    setVyWords(null);
    setVyStatusNotice(null);
    setVyLoading(false);
    setDraftText('');
    setShareFeedback(null);
  }, [currentScope, locale]);

  useEffect(() => {
    if (!aiEnabled) {
      wordsActingRef.current = false;
      wordsSeqRef.current += 1;
      setVyLoading(false);
    }
  }, [aiEnabled]);

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
  }, [onScopeRevoked]);

  useEffect(() => {
    onMeetingNotFoundRef.current = onMeetingNotFound;
  }, [onMeetingNotFound]);

  useEffect(() => {
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const sameOnlineTenant =
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (bound === null || bound === userId);
      if (!sameOnlineTenant && mountedRef.current) {
        wordsActingRef.current = false;
        wordsSeqRef.current += 1;
        setVyLoading(false);
      }
    });
  }, [serverUrl, orgSlug, userId]);

  function isSameOnlineTenantEpoch(startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      (bound === null || bound === userId)
    );
  }

  const eligible = canViewOverdueReminderCard({
    role,
    hasPublishedMinutes,
    resultsRestricted,
    accessRevoked,
  });

  const overdueQueryKey = useMemo(
    () => ['meetings', 'overdue-items', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  // Sensitive read (`sensitive: true`): fetch once per mount/invalidation, never refetch on window focus.
  const overdueQuery = useQuery<ReminderOverdueItems, QueryReasonError>({
    queryKey: overdueQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const outcome = await loadMeetingOverdueItems(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          role,
          hasPublishedMinutes,
          resultsRestricted,
          accessRevoked,
        },
      );
      if (signal.aborted || !isSameOnlineTenantEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        const err: QueryReasonError = new Error(outcome.reason);
        err.reason = outcome.reason;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          revokedErrRef.current = err;
          onScopeRevokedRef.current();
        } else if (outcome.reason === 'not-found') {
          notFoundErrRef.current = err;
          onMeetingNotFoundRef.current();
        }
        throw err;
      }
      return outcome.value;
    },
    enabled: eligible && hasLiveDetail && !isReadOnly,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const err = overdueQuery.error;
    if (!err || !err.reason || isReadOnly || accessRevoked) return;
    if (err.reason === 'module-disabled' || err.reason === 'auth') {
      if (revokedErrRef.current !== err) {
        revokedErrRef.current = err;
        onScopeRevokedRef.current();
      }
    } else if (err.reason === 'not-found') {
      if (notFoundErrRef.current !== err) {
        notFoundErrRef.current = err;
        onMeetingNotFoundRef.current();
      }
    }
  }, [overdueQuery.error, isReadOnly, accessRevoked]);

  const items = overdueQuery.data?.items ?? [];
  const selectedItem = useMemo(
    () => items.find((entry) => entry.itemId === selectedItemId) ?? null,
    [items, selectedItemId],
  );

  function buildDraftFor(
    item: ReminderOverdueItem,
    lang: ReminderLanguage,
    customWords: ReminderWords | null,
  ): string {
    const tr = createTranslator(lang);
    const built = buildMeetingReminderDraft({
      title: item.title,
      dueOn: item.dueOn,
      labels: {
        greeting: customWords?.greeting ?? tr('meetings.detail.reminder.greeting'),
        line: (title, date) => tr('meetings.detail.reminder.line', { title, date }),
        closing: customWords?.closing ?? tr('meetings.detail.reminder.closing'),
      },
      max: REMINDER_MAX_CHARS,
    });
    return built.ok ? built.text : '';
  }

  function handleSelectItem(item: ReminderOverdueItem) {
    wordsActingRef.current = false;
    wordsSeqRef.current += 1;
    setVyLoading(false);
    setVyWords(null);
    setVyStatusNotice(null);
    setShareFeedback(null);
    if (selectedItemId === item.itemId) {
      setSelectedItemId(null);
      setDraftText('');
      return;
    }
    setSelectedItemId(item.itemId);
    setDraftText(buildDraftFor(item, reminderLang, null));
  }

  function handleSwitchLanguage(nextLang: ReminderLanguage) {
    if (nextLang === reminderLang) return;
    wordsActingRef.current = false;
    wordsSeqRef.current += 1;
    setVyLoading(false);
    setVyWords(null);
    setVyStatusNotice(null);
    setShareFeedback(null);
    setReminderLang(nextLang);
    if (selectedItem) {
      setDraftText(buildDraftFor(selectedItem, nextLang, null));
    }
  }

  function handleResetDefaultWording() {
    if (!selectedItem) return;
    wordsActingRef.current = false;
    wordsSeqRef.current += 1;
    setVyLoading(false);
    setVyWords(null);
    setVyStatusNotice(null);
    setShareFeedback(null);
    setDraftText(buildDraftFor(selectedItem, reminderLang, null));
  }

  async function handleAskVyWording() {
    if (!selectedItem || !eligible || isReadOnly || !aiEnabled || vyLoading || wordsActingRef.current) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    const seq = ++wordsSeqRef.current;
    const targetItem = selectedItem;
    const targetLang = reminderLang;
    const late = reminderLateOf(computeDaysOverdue(targetItem.dueOn));

    wordsActingRef.current = true;
    setVyLoading(true);
    setVyStatusNotice(null);

    try {
      const outcome = await loadMeetingReminderWords(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          late,
          language: targetLang,
          role,
          aiEnabled,
          accessRevoked,
        },
      );
      if (!mountedRef.current || scopeRef.current !== activeScope || wordsSeqRef.current !== seq) {
        return;
      }
      if (!isSameOnlineTenantEpoch(startEpoch)) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevokedRef.current();
          return;
        }
        setVyStatusNotice({
          tone: 'danger',
          text: t(safeMeetingErrorKey(outcome.reason)),
        });
        return;
      }

      const wording = outcome.value;
      if (wording.ai === 'used' && wording.words) {
        setVyWords(wording.words);
        setDraftText(buildDraftFor(targetItem, targetLang, wording.words));
        setVyStatusNotice({
          tone: 'info',
          text: t(wordingStateMessageKey('used')),
        });
      } else {
        setVyStatusNotice({
          tone: wording.ai === 'failed' ? 'warn' : 'info',
          text: t(wordingStateMessageKey(wording.ai)),
        });
      }
    } finally {
      if (scopeRef.current === activeScope && wordsSeqRef.current === seq) {
        wordsActingRef.current = false;
        if (mountedRef.current) {
          setVyLoading(false);
        }
      }
    }
  }

  async function handleCopyOrShare(mode: 'copy' | 'share') {
    const cleanText = sanitizeReminderShareText(draftText);
    if (cleanText.length === 0 || cleanText.length > REMINDER_MAX_CHARS) return;
    const activeScope = currentScope;
    setShareFeedback(null);
    if (mode === 'copy') {
      const copied = await sharePort.copyText(cleanText);
      if (!mountedRef.current || scopeRef.current !== activeScope) return;
      setShareFeedback(
        copied
          ? { tone: 'info', text: t('meetings.detail.reminder.copied') }
          : { tone: 'danger', text: t('meetings.detail.reminder.shareUnavailable') },
      );
      return;
    }
    const result = await sharePort.shareText({
      title: t('meetings.detail.reminder.title'),
      message: cleanText,
    });
    if (!mountedRef.current || scopeRef.current !== activeScope) return;
    if (result === 'shared') {
      setShareFeedback({ tone: 'info', text: t('meetings.detail.reminder.shared') });
    } else if (result === 'unavailable') {
      setShareFeedback({ tone: 'danger', text: t('meetings.detail.reminder.shareUnavailable') });
    }
  }

  if (!eligible) return null;
  if ((!hasLiveDetail || isReadOnly) && items.length === 0) return null;
  if (!overdueQuery.isPending && !overdueQuery.isError && items.length === 0) return null;

  const cleanDraft = sanitizeReminderShareText(draftText);
  const draftLength = cleanDraft.length;
  const draftTooLong = draftLength > REMINDER_MAX_CHARS;
  const canShareDraft = selectedItem !== null && draftLength > 0 && !draftTooLong;

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
      ]}
    >
      <View style={styles.row}>
        <SectionHeading>{t('meetings.detail.reminder.title')}</SectionHeading>
        {items.length > 0 ? (
          <Badge
            label={t('meetings.detail.reminder.countBadge', { count: String(items.length) })}
            tone="warn"
          />
        ) : null}
      </View>
      <Body tone="muted">{t('meetings.detail.reminder.subtitle')}</Body>

      {isReadOnly ? (
        <Banner tone="info">
          <Body tone="muted">{t('meetings.detail.reminder.offlineNote')}</Body>
        </Banner>
      ) : null}

      {overdueQuery.isPending && hasLiveDetail && !isReadOnly ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <ActivityIndicator accessibilityLabel={t('meetings.detail.reminder.loading')} />
          <Body tone="muted">{t('meetings.detail.reminder.loading')}</Body>
        </View>
      ) : overdueQuery.isError ? (
        <View style={{ gap: 8 }}>
          <Banner tone="danger">
            <Body tone="danger">
              {t(safeMeetingErrorKey(overdueQuery.error.reason ?? 'refused'))}
            </Body>
          </Banner>
          <View style={{ alignSelf: 'flex-start' }}>
            <SecondaryButton
              label={t('meetings.prep.retry')}
              disabled={isReadOnly}
              onPress={() => void overdueQuery.refetch()}
            />
          </View>
        </View>
      ) : (
        <View style={{ gap: 10 }}>
          <View style={{ gap: 8 }}>
            {items.map((item) => {
              const selected = selectedItemId === item.itemId;
              const dueText = formatReminderDay(item.dueOn) ?? item.dueOn;
              const late = reminderLateOf(computeDaysOverdue(item.dueOn));
              return (
                <Pressable
                  key={item.itemId}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={`${item.title}, ${t('meetings.detail.reminder.dueLabel', { date: dueText })}`}
                  onPress={() => handleSelectItem(item)}
                  style={{
                    minHeight: 48,
                    borderWidth: selected ? 2 : 1,
                    borderColor: selected ? palette.primary : palette.border,
                    borderRadius: 10,
                    padding: 10,
                    backgroundColor: palette.background,
                    gap: 6,
                  }}
                >
                  <Body>{item.title}</Body>
                  <View style={styles.actionsRow}>
                    <Badge
                      label={t('meetings.detail.reminder.dueLabel', { date: dueText })}
                      tone="danger"
                    />
                    <Badge label={t(lateBadgeKey(late))} tone="warn" />
                  </View>
                </Pressable>
              );
            })}
          </View>

          {!selectedItem ? (
            <Body tone="muted">{t('meetings.detail.reminder.selectHint')}</Body>
          ) : (
            <View
              style={{
                borderTopWidth: 1,
                borderTopColor: palette.border,
                paddingTop: 10,
                gap: 10,
              }}
            >
              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                  {t('meetings.detail.reminder.languageLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  <ChoiceChip
                    label={t('meetings.detail.reminder.langVi')}
                    selected={reminderLang === 'vi'}
                    disabled={vyLoading}
                    onPress={() => handleSwitchLanguage('vi')}
                  />
                  <ChoiceChip
                    label={t('meetings.detail.reminder.langEn')}
                    selected={reminderLang === 'en'}
                    disabled={vyLoading}
                    onPress={() => handleSwitchLanguage('en')}
                  />
                </View>
              </View>

              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                  {t('meetings.detail.reminder.draftLabel')}
                </Text>
                {vyWords ? (
                  <View style={styles.actionsRow}>
                    <Badge label={t('meetings.detail.reminder.vyBadge')} tone="warn" />
                  </View>
                ) : null}
                <TextInput
                  value={draftText}
                  onChangeText={(next) => {
                    setDraftText(next);
                    setShareFeedback(null);
                  }}
                  multiline
                  numberOfLines={5}
                  textAlignVertical="top"
                  placeholder={t('meetings.detail.reminder.draftPlaceholder')}
                  placeholderTextColor={palette.muted}
                  accessibilityLabel={t('meetings.detail.reminder.draftLabel')}
                  style={[
                    styles.input,
                    {
                      minHeight: 120,
                      borderColor: draftTooLong ? palette.danger : palette.border,
                      color: palette.text,
                      backgroundColor: palette.background,
                    },
                  ]}
                />
                <Text
                  style={[
                    styles.meta,
                    { color: draftTooLong ? palette.danger : palette.muted },
                  ]}
                >
                  {t('meetings.detail.reminder.charCount', {
                    count: String(draftLength),
                    max: String(REMINDER_MAX_CHARS),
                  })}
                </Text>
                {draftTooLong ? (
                  <Banner tone="danger">
                    <Body tone="danger">
                      {t('meetings.detail.reminder.tooLong', {
                        max: String(REMINDER_MAX_CHARS),
                      })}
                    </Body>
                  </Banner>
                ) : draftLength === 0 ? (
                  <Banner tone="warn">
                    <Body tone="warning">{t('meetings.detail.reminder.emptyDraft')}</Body>
                  </Banner>
                ) : null}
              </View>

              {aiEnabled && !isReadOnly ? (
                <View style={{ gap: 6 }}>
                  <Body tone="muted">{t('meetings.detail.reminder.vyNote')}</Body>
                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={
                        vyLoading
                          ? t('meetings.detail.reminder.vyLoading')
                          : vyWords
                            ? t('meetings.detail.reminder.vyAgain')
                            : t('meetings.detail.reminder.vyButton')
                      }
                      busy={vyLoading}
                      disabled={vyLoading || isReadOnly}
                      onPress={() => void handleAskVyWording()}
                    />
                    {vyWords ? (
                      <SecondaryButton
                        label={t('meetings.detail.reminder.vyReset')}
                        disabled={vyLoading}
                        onPress={handleResetDefaultWording}
                      />
                    ) : null}
                  </View>
                </View>
              ) : !aiEnabled ? (
                <Banner tone="info">
                  <Body tone="muted">{t('meetings.detail.reminder.aiOffNote')}</Body>
                </Banner>
              ) : null}

              {vyStatusNotice ? (
                <Banner tone={vyStatusNotice.tone}>
                  <Body
                    tone={
                      vyStatusNotice.tone === 'danger'
                        ? 'danger'
                        : vyStatusNotice.tone === 'warn'
                          ? 'warning'
                          : 'muted'
                    }
                  >
                    {vyStatusNotice.text}
                  </Body>
                </Banner>
              ) : null}

              <View style={styles.actionsRow}>
                <PrimaryButton
                  label={t('meetings.detail.reminder.copyButton')}
                  disabled={!canShareDraft}
                  onPress={() => void handleCopyOrShare('copy')}
                />
                <SecondaryButton
                  label={t('meetings.detail.reminder.shareButton')}
                  disabled={!canShareDraft}
                  onPress={() => void handleCopyOrShare('share')}
                />
              </View>

              {shareFeedback ? (
                <Banner tone={shareFeedback.tone === 'danger' ? 'danger' : 'info'}>
                  <Body tone={shareFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                    {shareFeedback.text}
                  </Body>
                </Banner>
              ) : null}
            </View>
          )}
        </View>
      )}
    </View>
  );
}
