// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Quick Capture sheet/view for private to-dos and private notes (issue #10091).
// Persists drafts to the encrypted device offline queue first, syncs idempotently when online,
// and lists pending items with >=48px retry/remove controls.

import { useEffect, useState } from 'react';
import { ScrollView, Text, TextInput, View } from 'react-native';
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
import type { CachedTodoPriority } from './cache.ts';
import {
  computeQuickRescheduleDates,
  validateQuickCaptureDraft,
  type QuickCaptureValidationError,
} from './model.ts';
import type { OfflineCaptureKind, QueuedTeamworkCaptureItem } from './offline-queue.ts';
import type { TeamworkFeedbackBanner } from './MyWorkMobileView.tsx';

export interface QuickCaptureSubmitDraft {
  kind: OfflineCaptureKind;
  title: string;
  body: string;
  dueOn: string | null;
  priority: CachedTodoPriority;
}

export interface QuickCaptureSheetProps {
  locale: Locale;
  todayIso: string;
  defaultKind?: OfflineCaptureKind;
  items: readonly QueuedTeamworkCaptureItem[];
  canSaveOffline: boolean;
  isOfflineOrReadOnly: boolean;
  submitting: boolean;
  syncingQueue: boolean;
  feedback: TeamworkFeedbackBanner | null;
  showCloseButton?: boolean;
  onClose?: () => void;
  onSubmit: (draft: QuickCaptureSubmitDraft) => Promise<boolean>;
  onSyncNow: () => void;
  onRetryItem: (itemId: string) => void;
  onRemoveItem: (itemId: string) => void;
}

function formatValidationError(error: QuickCaptureValidationError): string {
  switch (error.reason) {
    case 'empty_title':
      return t('teamwork.capture.validation.emptyTitle');
    case 'title_too_long':
      return t('teamwork.capture.validation.titleTooLong', { max: String(error.max ?? 200) });
    case 'body_too_long':
      return t('teamwork.capture.validation.bodyTooLong', { max: String(error.max ?? 4000) });
    case 'control_chars':
      return t('teamwork.capture.validation.controlChars');
  }
}

type DueDatePreset = 'none' | 'today' | 'tomorrow' | 'nextMonday';

export function QuickCaptureSheet(props: QuickCaptureSheetProps) {
  const {
    locale,
    todayIso,
    defaultKind = 'todo',
    items,
    canSaveOffline,
    isOfflineOrReadOnly,
    submitting,
    syncingQueue,
    feedback,
    showCloseButton = false,
    onClose,
    onSubmit,
    onSyncNow,
    onRetryItem,
    onRemoveItem,
  } = props;
  const palette = usePalette();
  const quickDates = computeQuickRescheduleDates(todayIso);

  const [kind, setKind] = useState<OfflineCaptureKind>(defaultKind);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [duePreset, setDuePreset] = useState<DueDatePreset>('today');
  const [priority, setPriority] = useState<CachedTodoPriority>(4);
  const [validationError, setValidationError] = useState<string | null>(null);

  const resolvedDueOn =
    duePreset === 'none'
      ? null
      : duePreset === 'today'
        ? quickDates.today
        : duePreset === 'tomorrow'
          ? quickDates.tomorrow
          : quickDates.nextMonday;

  useEffect(() => {
    setKind(defaultKind);
  }, [defaultKind]);

  async function handleSubmit() {
    setValidationError(null);
    if (!canSaveOffline) {
      setValidationError(t('teamwork.capture.syncScopeRequired'));
      return;
    }
    const validated = validateQuickCaptureDraft({
      kind,
      title,
      body,
      dueOn: kind === 'todo' ? resolvedDueOn : null,
      priority,
    });
    if (!validated.ok) {
      setValidationError(formatValidationError(validated));
      return;
    }
    const saved = await onSubmit({
      kind: validated.kind,
      title: validated.title,
      body: validated.body,
      dueOn: validated.dueOn,
      priority: validated.priority,
    });
    if (saved) {
      setTitle('');
      setBody('');
      if (validated.kind === 'todo') {
        setDuePreset('today');
        setPriority(4);
      }
    }
  }

  return (
    <ScrollView
      style={styles.scrollContainer}
      contentContainerStyle={styles.scrollContent}
      keyboardShouldPersistTaps="handled"
    >
      <View style={styles.row}>
        <SectionHeading>{t('teamwork.capture.title')}</SectionHeading>
        {showCloseButton && onClose ? (
          <SecondaryButton
            label={t('teamwork.capture.closeSheet')}
            onPress={onClose}
          />
        ) : null}
      </View>

      <Body tone="muted">{t('teamwork.capture.subtitle')}</Body>

      {!canSaveOffline ? (
        <Banner tone="warn">
          <Body tone="warning">{t('teamwork.capture.syncScopeRequired')}</Body>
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

      <View
        style={[
          styles.card,
          { backgroundColor: palette.surface, borderColor: palette.border },
        ]}
      >
        <View style={styles.actionsRow}>
          <ChoiceChip
            label={t('teamwork.capture.kindTodo')}
            selected={kind === 'todo'}
            disabled={submitting}
            onPress={() => {
              setKind('todo');
              setValidationError(null);
            }}
          />
          <ChoiceChip
            label={t('teamwork.capture.kindNote')}
            selected={kind === 'note'}
            disabled={submitting}
            onPress={() => {
              setKind('note');
              setValidationError(null);
            }}
          />
        </View>

        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
          {t('teamwork.capture.titleLabel')}
        </Text>
        <TextInput
          accessibilityLabel={t('teamwork.capture.titleLabel')}
          value={title}
          onChangeText={(value) => {
            setTitle(value);
            if (validationError) setValidationError(null);
          }}
          placeholder={
            kind === 'todo'
              ? t('teamwork.capture.titlePlaceholderTodo')
              : t('teamwork.capture.titlePlaceholderNote')
          }
          placeholderTextColor={palette.muted}
          editable={!submitting}
          returnKeyType="done"
          style={[
            styles.input,
            {
              borderColor: palette.border,
              color: palette.text,
              backgroundColor: palette.background,
            },
          ]}
        />

        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
          {kind === 'todo'
            ? t('teamwork.capture.bodyLabelTodo')
            : t('teamwork.capture.bodyLabelNote')}
        </Text>
        <TextInput
          accessibilityLabel={
            kind === 'todo'
              ? t('teamwork.capture.bodyLabelTodo')
              : t('teamwork.capture.bodyLabelNote')
          }
          value={body}
          onChangeText={(value) => {
            setBody(value);
            if (validationError) setValidationError(null);
          }}
          placeholder={
            kind === 'todo'
              ? t('teamwork.capture.bodyPlaceholderTodo')
              : t('teamwork.capture.bodyPlaceholderNote')
          }
          placeholderTextColor={palette.muted}
          editable={!submitting}
          multiline
          textAlignVertical="top"
          style={[
            styles.input,
            {
              minHeight: 92,
              borderColor: palette.border,
              color: palette.text,
              backgroundColor: palette.background,
            },
          ]}
        />

        {kind === 'todo' ? (
          <>
            <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
              {t('teamwork.capture.dueLabel')}
            </Text>
            <View style={styles.actionsRow}>
              <ChoiceChip
                label={t('teamwork.capture.dueNone')}
                selected={duePreset === 'none'}
                disabled={submitting}
                onPress={() => setDuePreset('none')}
              />
              <ChoiceChip
                label={t('teamwork.capture.dueToday')}
                selected={duePreset === 'today'}
                disabled={submitting}
                onPress={() => setDuePreset('today')}
              />
              <ChoiceChip
                label={t('teamwork.capture.dueTomorrow')}
                selected={duePreset === 'tomorrow'}
                disabled={submitting}
                onPress={() => setDuePreset('tomorrow')}
              />
              <ChoiceChip
                label={t('teamwork.capture.dueNextMonday')}
                selected={duePreset === 'nextMonday'}
                disabled={submitting}
                onPress={() => setDuePreset('nextMonday')}
              />
            </View>

            <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
              {t('teamwork.capture.priorityLabel')}
            </Text>
            <View style={styles.actionsRow}>
              <ChoiceChip
                label={t('teamwork.item.priorityBadge', { priority: '1' })}
                selected={priority === 1}
                disabled={submitting}
                onPress={() => setPriority(1)}
              />
              <ChoiceChip
                label={t('teamwork.item.priorityBadge', { priority: '2' })}
                selected={priority === 2}
                disabled={submitting}
                onPress={() => setPriority(2)}
              />
              <ChoiceChip
                label={t('teamwork.item.priorityBadge', { priority: '3' })}
                selected={priority === 3}
                disabled={submitting}
                onPress={() => setPriority(3)}
              />
              <ChoiceChip
                label={t('teamwork.capture.priorityNormal')}
                selected={priority === 4}
                disabled={submitting}
                onPress={() => setPriority(4)}
              />
            </View>
          </>
        ) : null}

        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('teamwork.capture.privacyHint')}
        </Text>

        {validationError ? <Body tone="danger">{validationError}</Body> : null}

        <PrimaryButton
          label={
            submitting
              ? t('teamwork.capture.submitting')
              : kind === 'todo'
                ? t('teamwork.capture.submitTodo')
                : t('teamwork.capture.submitNote')
          }
          busy={submitting}
          disabled={!canSaveOffline || submitting}
          onPress={() => void handleSubmit()}
        />
      </View>

      <View style={styles.row}>
        <SectionHeading>
          {t('teamwork.queue.heading', { count: String(items.length) })}
        </SectionHeading>
        {items.length > 0 ? (
          <SecondaryButton
            label={syncingQueue ? t('teamwork.queue.syncing') : t('teamwork.queue.syncNow')}
            busy={syncingQueue}
            disabled={isOfflineOrReadOnly || syncingQueue}
            onPress={onSyncNow}
          />
        ) : null}
      </View>

      {items.length === 0 ? (
        <Body tone="muted">{t('teamwork.queue.empty')}</Body>
      ) : (
        items.map((item) => {
          const statusLabel =
            item.status === 'syncing'
              ? t('teamwork.queue.statusSyncing')
              : item.status === 'failed'
                ? t('teamwork.queue.statusFailed')
                : t('teamwork.queue.statusPending');
          const statusTone =
            item.status === 'failed'
              ? 'danger'
              : item.status === 'syncing'
                ? 'info'
                : 'warn';

          return (
            <View
              key={item.id}
              style={[
                styles.card,
                {
                  backgroundColor: palette.surface,
                  borderColor: item.status === 'failed' ? palette.danger : palette.border,
                },
              ]}
            >
              <View style={styles.actionsRow}>
                <Badge
                  label={
                    item.kind === 'todo'
                      ? t('teamwork.capture.kindTodo')
                      : t('teamwork.capture.kindNote')
                  }
                  tone="info"
                />
                <Badge label={statusLabel} tone={statusTone} />
              </View>

              <Text style={[styles.cardTitle, { color: palette.text }]}>{item.title}</Text>

              {item.body.trim().length > 0 ? (
                <Text numberOfLines={3} style={[styles.meta, { color: palette.muted }]}>
                  {item.body.trim()}
                </Text>
              ) : null}

              <View style={styles.row}>
                {item.kind === 'todo' && item.dueOn ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.item.dueOn', { date: formatDateShort(item.dueOn, locale) })}
                  </Text>
                ) : null}
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.queue.savedAt', {
                    time: formatDateTimeShort(item.createdAt, locale),
                  })}
                </Text>
              </View>

              {item.attempts > 0 ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.queue.retryCount', { attempts: String(item.attempts) })}
                </Text>
              ) : null}

              {item.lastErrorMessage ? (
                <Body tone="danger">{item.lastErrorMessage}</Body>
              ) : null}

              <View style={styles.actionsRow}>
                {item.retryable ? (
                  <SecondaryButton
                    label={t('teamwork.queue.retry')}
                    accessibilityLabel={`${t('teamwork.queue.retry')}: ${item.title}`}
                    disabled={isOfflineOrReadOnly || syncingQueue || item.status === 'syncing'}
                    onPress={() => onRetryItem(item.id)}
                  />
                ) : null}
                <SecondaryButton
                  label={t('teamwork.queue.remove')}
                  accessibilityLabel={`${t('teamwork.queue.remove')}: ${item.title}`}
                  disabled={syncingQueue && item.status === 'syncing'}
                  onPress={() => onRemoveItem(item.id)}
                />
              </View>
            </View>
          );
        })
      )}
    </ScrollView>
  );
}
