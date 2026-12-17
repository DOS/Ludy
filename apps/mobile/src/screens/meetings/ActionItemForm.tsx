// SPDX-License-Identifier: AGPL-3.0-only
// Accessible inline form for creating or editing a draft meeting action item on mobile (issue #9501, Slice 3i).

import { useMemo } from 'react';
import { Text, TextInput, View } from 'react-native';
import { t } from '../../runtime.ts';
import { Banner, Body, ChoiceChip, PrimaryButton, SecondaryButton } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import {
  ACTION_ITEM_TEXT_MAX,
  ACTION_ITEM_TITLE_MAX,
  type ActionItemFormBuildError,
  type OrgMemberSummary,
} from './model.ts';

export interface ActionItemFormProps {
  mode: 'create' | 'edit';
  title: string;
  who: string;
  whoUserId: string | null;
  when: string;
  whenDate: string;
  attendeeOptions: readonly string[];
  orgMembers: readonly Pick<OrgMemberSummary, 'userId' | 'displayName' | 'email'>[];
  busy: boolean;
  reloading?: boolean;
  isReadOnly: boolean;
  showReload?: boolean;
  lockedOut?: boolean;
  errorText: string | null;
  onChangeTitle: (value: string) => void;
  onChangeWho: (value: string) => void;
  onChangeWhoUserId: (value: string | null) => void;
  onChangeWhen: (value: string) => void;
  onChangeWhenDate: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
  onReloadLatest?: () => void;
}

export function actionItemFormErrorText(reason: ActionItemFormBuildError): string {
  switch (reason) {
    case 'title-empty':
      return t('meetings.detail.actionItem.validation.titleEmpty');
    case 'title-too-long':
      return t('meetings.detail.actionItem.validation.titleTooLong', {
        max: String(ACTION_ITEM_TITLE_MAX),
      });
    case 'who-too-long':
      return t('meetings.detail.actionItem.validation.whoTooLong', {
        max: String(ACTION_ITEM_TEXT_MAX),
      });
    case 'when-too-long':
      return t('meetings.detail.actionItem.validation.whenTooLong', {
        max: String(ACTION_ITEM_TEXT_MAX),
      });
    case 'invalid-date':
      return t('meetings.detail.actionItem.validation.invalidDate');
    case 'invalid-meeting':
    case 'invalid-item':
    case 'invalid-assignee':
      return t('meetings.detail.error.invalidInput');
  }
}

export function ActionItemForm(props: ActionItemFormProps) {
  const {
    mode,
    title,
    who,
    whoUserId,
    when,
    whenDate,
    attendeeOptions,
    orgMembers,
    busy,
    reloading = false,
    isReadOnly,
    showReload = false,
    lockedOut = false,
    errorText,
    onChangeTitle,
    onChangeWho,
    onChangeWhoUserId,
    onChangeWhen,
    onChangeWhenDate,
    onSubmit,
    onCancel,
    onReloadLatest,
  } = props;
  const palette = usePalette();
  const lockedInputs = busy || reloading || isReadOnly || lockedOut;
  const submitDisabled = lockedInputs || showReload || title.trim().length === 0;
  const unknownMemberLabel = t('meetings.detail.actionItem.unknownMember');
  const memberLabelsById = useMemo(() => {
    const map = new Map<string, string>();
    for (const member of orgMembers) {
      map.set(
        member.userId.toLowerCase(),
        member.displayName?.trim() || member.email?.trim() || unknownMemberLabel,
      );
    }
    return map;
  }, [orgMembers, unknownMemberLabel]);

  return (
    <View
      style={[
        styles.card,
        {
          borderColor: palette.border,
          backgroundColor: palette.background,
          gap: 10,
        },
      ]}
    >
      <Text accessibilityRole="header" style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
        {mode === 'create'
          ? t('meetings.detail.actionItem.createHeading')
          : t('meetings.detail.actionItem.editHeading')}
      </Text>

      <View style={{ gap: 6 }}>
        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
          {t('meetings.detail.actionItem.titleLabel')}
        </Text>
        <TextInput
          accessibilityLabel={t('meetings.detail.actionItem.titleLabel')}
          value={title}
          onChangeText={onChangeTitle}
          maxLength={ACTION_ITEM_TITLE_MAX}
          editable={!lockedInputs}
          placeholder={t('meetings.detail.actionItem.titlePlaceholder')}
          placeholderTextColor={palette.muted}
          style={[
            styles.input,
            {
              borderColor: palette.border,
              color: palette.text,
              backgroundColor: palette.surface,
            },
          ]}
        />
      </View>

      <View style={{ gap: 6 }}>
        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
          {t('meetings.detail.actionItem.whoLabel')}
        </Text>
        <TextInput
          accessibilityLabel={t('meetings.detail.actionItem.whoLabel')}
          value={who}
          onChangeText={onChangeWho}
          maxLength={ACTION_ITEM_TEXT_MAX}
          editable={!lockedInputs}
          placeholder={t('meetings.detail.actionItem.whoPlaceholder')}
          placeholderTextColor={palette.muted}
          style={[
            styles.input,
            {
              borderColor: palette.border,
              color: palette.text,
              backgroundColor: palette.surface,
            },
          ]}
        />
      </View>

      <View style={{ gap: 6 }}>
        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
          {t('meetings.detail.actionItem.attendeeLabel')}
        </Text>
        <View style={styles.actionsRow}>
          <ChoiceChip
            label={t('meetings.detail.actionItem.noAttendee')}
            selected={whoUserId === null}
            disabled={lockedInputs}
            onPress={() => onChangeWhoUserId(null)}
          />
          {attendeeOptions.map((memberId) => (
            <ChoiceChip
              key={memberId}
              label={memberLabelsById.get(memberId.toLowerCase()) ?? unknownMemberLabel}
              selected={whoUserId?.toLowerCase() === memberId.toLowerCase()}
              disabled={lockedInputs}
              onPress={() => onChangeWhoUserId(memberId)}
            />
          ))}
        </View>
      </View>

      <View style={{ gap: 6 }}>
        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
          {t('meetings.detail.actionItem.whenLabel')}
        </Text>
        <TextInput
          accessibilityLabel={t('meetings.detail.actionItem.whenLabel')}
          value={when}
          onChangeText={onChangeWhen}
          maxLength={ACTION_ITEM_TEXT_MAX}
          editable={!lockedInputs}
          placeholder={t('meetings.detail.actionItem.whenPlaceholder')}
          placeholderTextColor={palette.muted}
          style={[
            styles.input,
            {
              borderColor: palette.border,
              color: palette.text,
              backgroundColor: palette.surface,
            },
          ]}
        />
      </View>

      <View style={{ gap: 6 }}>
        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
          {t('meetings.detail.actionItem.whenDateLabel')}
        </Text>
        <TextInput
          accessibilityLabel={t('meetings.detail.actionItem.whenDateLabel')}
          value={whenDate}
          onChangeText={onChangeWhenDate}
          maxLength={10}
          keyboardType="numbers-and-punctuation"
          autoCapitalize="none"
          autoCorrect={false}
          editable={!lockedInputs}
          placeholder={t('meetings.detail.actionItem.whenDatePlaceholder')}
          placeholderTextColor={palette.muted}
          style={[
            styles.input,
            {
              borderColor: palette.border,
              color: palette.text,
              backgroundColor: palette.surface,
            },
          ]}
        />
      </View>

      {errorText ? (
        <Banner tone="danger">
          <Body tone="danger">{errorText}</Body>
        </Banner>
      ) : null}

      <View style={styles.actionsRow}>
        {mode === 'edit' && showReload && !lockedOut && onReloadLatest ? (
          <PrimaryButton
            label={
              reloading
                ? t('meetings.detail.actionItem.reloading')
                : t('meetings.detail.actionItem.reloadButton')
            }
            busy={reloading}
            disabled={reloading || busy || isReadOnly}
            onPress={onReloadLatest}
          />
        ) : (
          <PrimaryButton
            label={
              mode === 'create'
                ? busy
                  ? t('meetings.detail.actionItem.creating')
                  : t('meetings.detail.actionItem.createSubmit')
                : busy
                  ? t('meetings.detail.actionItem.saving')
                  : t('meetings.detail.actionItem.saveButton')
            }
            busy={busy}
            disabled={submitDisabled}
            onPress={onSubmit}
          />
        )}
        <SecondaryButton
          label={t('meetings.detail.actionItem.cancelButton')}
          disabled={busy || reloading}
          onPress={onCancel}
        />
      </View>
    </View>
  );
}
