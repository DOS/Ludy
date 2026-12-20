// SPDX-License-Identifier: AGPL-3.0-only
// Accessible inline form for creating or editing a draft meeting action item on mobile (issue #9501, Slice 3i, #10554).

import { type ComponentRef, useEffect, useMemo, useRef } from 'react';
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
  onSubmit: () => void | Promise<unknown>;
  onCancel: () => void | Promise<unknown>;
  onReloadLatest?: () => void | Promise<unknown>;
}

function isActionItemWhitespaceControl(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x85 ||
    code === 0x2028 ||
    code === 0x2029
  );
}

function isActionItemStrippedControlOrBidi(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x00ad ||
    code === 0x034f ||
    code === 0x061c ||
    code === 0x180e ||
    code === 0x200b ||
    code === 0x200c ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x2800 ||
    code === 0x3164 ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb)
  );
}

function isActionItemTagSurrogatePair(high: number, low: number): boolean {
  // Unicode Tags block U+E0000..U+E007F encodes as high surrogate 0xDB40 + low surrogate 0xDC00..0xDC7F.
  return high === 0xdb40 && low >= 0xdc00 && low <= 0xdc7f;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * Strips lone UTF-16 surrogates, C0/C1 control characters, NUL, and Unicode bidi/invisible controls,
 * replacing line/whitespace controls with spaces and collapsing whitespace for safe single-line display.
 */
export function sanitizeActionItemDisplayText(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          if (!isActionItemTagSurrogatePair(code, next)) {
            out += raw.slice(i, i + 2);
          }
          i += 1;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    if (isActionItemWhitespaceControl(code)) {
      out += ' ';
      continue;
    }
    if (isActionItemStrippedControlOrBidi(code)) {
      continue;
    }
    out += raw.charAt(i);
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Returns true only when the title still contains visible characters after stripping controls and bidi markers.
 */
export function hasVisibleActionItemTitle(title: string | null | undefined): boolean {
  return sanitizeActionItemDisplayText(title).replaceAll('\u200d', '').trim().length > 0;
}

/**
 * Normalizes an assignee ID by stripping control/bidi/lone-surrogate characters and trimming whitespace.
 * Returns null when the result is empty.
 */
export function normalizeActionItemAssigneeId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          if (!isActionItemTagSurrogatePair(code, next)) {
            out += raw.slice(i, i + 2);
          }
          i += 1;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    if (isActionItemWhitespaceControl(code) || isActionItemStrippedControlOrBidi(code)) {
      continue;
    }
    out += raw.charAt(i);
  }
  const trimmed = out.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Builds a lowercase userId -> sanitized display label map from org members in a single pass.
 * Skips blank userIds and falls back to unknownMemberLabel rather than exposing raw UUIDs.
 */
export function buildActionItemMemberLabels(
  orgMembers: readonly Pick<OrgMemberSummary, 'userId' | 'displayName' | 'email'>[] | null | undefined,
  unknownMemberLabel: string,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!Array.isArray(orgMembers)) return map;
  const safeFallback = sanitizeActionItemDisplayText(unknownMemberLabel) || unknownMemberLabel;
  for (const member of orgMembers) {
    if (!member || typeof member !== 'object') continue;
    const normalizedId = normalizeActionItemAssigneeId(member.userId);
    if (!normalizedId) continue;
    const key = normalizedId.toLowerCase();
    const cleanName = sanitizeActionItemDisplayText(member.displayName);
    const cleanEmail = sanitizeActionItemDisplayText(member.email);
    const label = cleanName || cleanEmail || safeFallback;
    const existing = map.get(key);
    if (existing === undefined || (existing === safeFallback && label !== safeFallback)) {
      map.set(key, label);
    }
  }
  return map;
}

/**
 * Filters blank IDs, deduplicates attendeeOptions case-insensitively, and appends any active
 * orphaned whoUserId so former or removed assignees stay visible and clearable.
 */
export function normalizeActionItemAttendeeOptions(
  attendeeOptions: readonly string[] | null | undefined,
  activeWhoUserId: string | null | undefined,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(attendeeOptions)) {
    for (const rawId of attendeeOptions) {
      const normalized = normalizeActionItemAssigneeId(rawId);
      if (!normalized) continue;
      const key = normalized.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(normalized);
    }
  }
  const normalizedActive = normalizeActionItemAssigneeId(activeWhoUserId);
  if (normalizedActive) {
    const activeKey = normalizedActive.toLowerCase();
    if (!seen.has(activeKey)) {
      seen.add(activeKey);
      result.push(normalizedActive);
    }
  }
  return result;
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
    default:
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
  const showReloadAction = mode === 'edit' && showReload && !lockedOut && Boolean(onReloadLatest);
  const titleValid = hasVisibleActionItemTitle(title);
  const submitDisabled = lockedInputs || showReload || !titleValid;
  const unknownMemberLabel = t('meetings.detail.actionItem.unknownMember');
  const sanitizedErrorText = useMemo(() => sanitizeActionItemDisplayText(errorText), [errorText]);
  const normalizedWhoUserId = useMemo(
    () => normalizeActionItemAssigneeId(whoUserId),
    [whoUserId],
  );
  const memberLabelsById = useMemo(
    () => buildActionItemMemberLabels(orgMembers, unknownMemberLabel),
    [orgMembers, unknownMemberLabel],
  );
  const normalizedAttendeeOptions = useMemo(
    () => normalizeActionItemAttendeeOptions(attendeeOptions, normalizedWhoUserId),
    [attendeeOptions, normalizedWhoUserId],
  );

  const actionLockRef = useRef(false);
  const epochRef = useRef(0);
  const whoInputRef = useRef<ComponentRef<typeof TextInput> | null>(null);
  const whenInputRef = useRef<ComponentRef<typeof TextInput> | null>(null);
  const whenDateInputRef = useRef<ComponentRef<typeof TextInput> | null>(null);

  const liveStateRef = useRef({
    busy,
    reloading,
    lockedInputs,
    submitDisabled,
    showReloadAction,
    onChangeWhoUserId,
    onSubmit,
    onCancel,
    onReloadLatest,
  });
  liveStateRef.current = {
    busy,
    reloading,
    lockedInputs,
    submitDisabled,
    showReloadAction,
    onChangeWhoUserId,
    onSubmit,
    onCancel,
    onReloadLatest,
  };

  useEffect(() => {
    return () => {
      epochRef.current += 1;
      actionLockRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!busy && !reloading) {
      epochRef.current += 1;
      actionLockRef.current = false;
    }
  }, [
    busy,
    reloading,
    mode,
    errorText,
    showReload,
    lockedOut,
    isReadOnly,
    title,
    who,
    whoUserId,
    when,
    whenDate,
  ]);

  function runLockedAction(action: () => void | Promise<unknown>): void {
    const epoch = epochRef.current;
    actionLockRef.current = true;
    const release = () => {
      if (
        epochRef.current === epoch &&
        !liveStateRef.current.busy &&
        !liveStateRef.current.reloading
      ) {
        actionLockRef.current = false;
      }
    };
    let handedOffToPromise = false;
    let threw = false;
    try {
      const result = action();
      if (isPromiseLike(result)) {
        handedOffToPromise = true;
        void Promise.resolve(result).then(release, release);
      }
    } catch (err) {
      threw = true;
      if (epochRef.current === epoch) {
        actionLockRef.current = false;
      }
      throw err;
    } finally {
      if (!handedOffToPromise && !threw) {
        queueMicrotask(release);
      }
    }
  }

  function handleSubmit(): void {
    const live = liveStateRef.current;
    if (actionLockRef.current || live.submitDisabled || live.showReloadAction) {
      return;
    }
    runLockedAction(live.onSubmit);
  }

  function handleReloadLatest(): void {
    const live = liveStateRef.current;
    if (
      actionLockRef.current ||
      live.lockedInputs ||
      !live.showReloadAction ||
      !live.onReloadLatest
    ) {
      return;
    }
    runLockedAction(live.onReloadLatest);
  }

  function handleCancel(): void {
    const live = liveStateRef.current;
    if (actionLockRef.current || live.busy || live.reloading) {
      return;
    }
    runLockedAction(live.onCancel);
  }

  function handleSelectAssignee(nextAssigneeId: string | null): void {
    const live = liveStateRef.current;
    if (actionLockRef.current || live.lockedInputs) {
      return;
    }
    live.onChangeWhoUserId(nextAssigneeId);
  }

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
          accessibilityState={{ disabled: lockedInputs }}
          value={title}
          onChangeText={onChangeTitle}
          maxLength={ACTION_ITEM_TITLE_MAX}
          editable={!lockedInputs}
          returnKeyType="next"
          onSubmitEditing={() => {
            if (!liveStateRef.current.lockedInputs) {
              whoInputRef.current?.focus();
            }
          }}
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
          ref={whoInputRef}
          accessibilityLabel={t('meetings.detail.actionItem.whoLabel')}
          accessibilityState={{ disabled: lockedInputs }}
          value={who}
          onChangeText={onChangeWho}
          maxLength={ACTION_ITEM_TEXT_MAX}
          editable={!lockedInputs}
          returnKeyType="next"
          onSubmitEditing={() => {
            if (!liveStateRef.current.lockedInputs) {
              whenInputRef.current?.focus();
            }
          }}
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
        <View
          accessibilityRole="radiogroup"
          accessibilityLabel={t('meetings.detail.actionItem.attendeeLabel')}
          style={styles.actionsRow}
        >
          <ChoiceChip
            label={t('meetings.detail.actionItem.noAttendee')}
            selected={normalizedWhoUserId === null}
            disabled={lockedInputs}
            onPress={() => handleSelectAssignee(null)}
          />
          {normalizedAttendeeOptions.map((memberId) => {
            const normalizedKey = memberId.toLowerCase();
            return (
              <ChoiceChip
                key={normalizedKey}
                label={memberLabelsById.get(normalizedKey) ?? unknownMemberLabel}
                selected={
                  normalizedWhoUserId !== null &&
                  normalizedWhoUserId.toLowerCase() === normalizedKey
                }
                disabled={lockedInputs}
                onPress={() => handleSelectAssignee(memberId)}
              />
            );
          })}
        </View>
      </View>

      <View style={{ gap: 6 }}>
        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
          {t('meetings.detail.actionItem.whenLabel')}
        </Text>
        <TextInput
          ref={whenInputRef}
          accessibilityLabel={t('meetings.detail.actionItem.whenLabel')}
          accessibilityState={{ disabled: lockedInputs }}
          value={when}
          onChangeText={onChangeWhen}
          maxLength={ACTION_ITEM_TEXT_MAX}
          editable={!lockedInputs}
          returnKeyType="next"
          onSubmitEditing={() => {
            if (!liveStateRef.current.lockedInputs) {
              whenDateInputRef.current?.focus();
            }
          }}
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
          ref={whenDateInputRef}
          accessibilityLabel={t('meetings.detail.actionItem.whenDateLabel')}
          accessibilityState={{ disabled: lockedInputs }}
          value={whenDate}
          onChangeText={onChangeWhenDate}
          maxLength={10}
          keyboardType="numbers-and-punctuation"
          autoCapitalize="none"
          autoCorrect={false}
          editable={!lockedInputs}
          returnKeyType="done"
          onSubmitEditing={handleSubmit}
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

      {sanitizedErrorText.length > 0 ? (
        <Banner tone="danger">
          <Body tone="danger">{sanitizedErrorText}</Body>
        </Banner>
      ) : null}

      <View style={styles.actionsRow}>
        {showReloadAction ? (
          <PrimaryButton
            label={
              reloading
                ? t('meetings.detail.actionItem.reloading')
                : t('meetings.detail.actionItem.reloadButton')
            }
            busy={reloading}
            disabled={lockedInputs}
            onPress={handleReloadLatest}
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
            onPress={handleSubmit}
          />
        )}
        <SecondaryButton
          label={t('meetings.detail.actionItem.cancelButton')}
          disabled={busy || reloading}
          onPress={handleCancel}
        />
      </View>
    </View>
  );
}
