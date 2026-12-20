// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile ActionItemForm (#10554):
// 1. Synchronous double-tap press locks on onSubmit, onReloadLatest, and onCancel with reset on state transitions.
// 2. Sanitized member labels (never leaking raw UUIDs), case-insensitive attendeeOptions deduplication,
//    and visible/clearable orphaned whoUserId rendering.
// 3. Invisible/control/bidi/NUL-only titles keep submitDisabled active.
// 4. Reload button lockedOut guard, sanitized errorText Banner, and actionItemFormErrorText runtime default fallback.
// 5. Mobile accessibility semantics: radiogroup on attendee chips, accessibilityState, returnKeyType, and onSubmitEditing.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import {
  ACTION_ITEM_TEXT_MAX,
  ACTION_ITEM_TITLE_MAX,
  type ActionItemFormBuildError,
} from '../src/screens/meetings/model.ts';

type Cleanup = (() => void) | void;

interface EffectRecord {
  deps: readonly unknown[] | undefined;
  cleanup: Cleanup;
}

interface PendingEffect {
  idx: number;
  effect: () => Cleanup;
  deps: readonly unknown[] | undefined;
}

interface MemoRecord {
  deps: readonly unknown[] | undefined;
  value: unknown;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (prev === undefined || next === undefined) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < next.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

const hookDriver = vi.hoisted(() => ({
  refs: [] as Array<{ current: unknown }>,
  refCursor: 0,
  memos: [] as MemoRecord[],
  memoCursor: 0,
  effects: [] as Array<EffectRecord | undefined>,
  effectCursor: 0,
  pendingEffects: [] as PendingEffect[],
  mounted: false,
}));

const stubComponents = vi.hoisted(() => {
  const View = (_props: Record<string, unknown>): ReactNode => null;
  const Text = (_props: Record<string, unknown>): ReactNode => null;
  const TextInput = (_props: Record<string, unknown>): ReactNode => null;
  const Banner = (_props: Record<string, unknown>): ReactNode => null;
  const Body = (_props: Record<string, unknown>): ReactNode => null;
  const ChoiceChip = (_props: Record<string, unknown>): ReactNode => null;
  const PrimaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const SecondaryButton = (_props: Record<string, unknown>): ReactNode => null;
  return {
    View,
    Text,
    TextInput,
    Banner,
    Body,
    ChoiceChip,
    PrimaryButton,
    SecondaryButton,
  };
});

const STUB_SET = new Set<unknown>(Object.values(stubComponents));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useRef: (<T,>(initialValue?: T) => {
      const idx = hookDriver.refCursor++;
      if (idx >= hookDriver.refs.length) {
        hookDriver.refs.push({ current: initialValue });
      }
      return hookDriver.refs[idx] as { current: T };
    }) as typeof actual.useRef,
    useMemo: (<T,>(factory: () => T, deps: readonly unknown[] | undefined) => {
      const idx = hookDriver.memoCursor++;
      const existing = hookDriver.memos[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        const value = factory();
        hookDriver.memos[idx] = { deps, value };
        return value;
      }
      return existing.value as T;
    }) as typeof actual.useMemo,
    useEffect: ((effect: () => Cleanup, deps?: readonly unknown[]) => {
      const idx = hookDriver.effectCursor++;
      const existing = hookDriver.effects[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        hookDriver.pendingEffects.push({ idx, effect, deps });
      }
    }) as typeof actual.useEffect,
  };
});

vi.mock('react-native', () => ({
  Text: stubComponents.Text,
  TextInput: stubComponents.TextInput,
  View: stubComponents.View,
}));

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator: makeTranslator } = await import('../src/i18n.ts');
  const translate = makeTranslator('vi');
  return {
    t: translate,
  };
});

vi.mock('../src/ui/parts.tsx', () => ({
  Banner: stubComponents.Banner,
  Body: stubComponents.Body,
  ChoiceChip: stubComponents.ChoiceChip,
  PrimaryButton: stubComponents.PrimaryButton,
  SecondaryButton: stubComponents.SecondaryButton,
}));

vi.mock('../src/ui/theme.ts', () => ({
  styles: new Proxy<Record<string, Record<string, unknown>>>(
    {},
    {
      get: () => ({}),
    },
  ),
  usePalette: () => ({
    background: '#ffffff',
    surface: '#f8f9fa',
    border: '#d0d7de',
    text: '#111827',
    muted: '#6b7280',
    primary: '#2563eb',
    primaryText: '#ffffff',
    danger: '#dc2626',
    dangerText: '#ffffff',
    warning: '#d97706',
    warningBg: '#fef3c7',
    success: '#16a34a',
    badgeBg: '#e5e7eb',
    badgeText: '#111827',
  }),
}));

const {
  ActionItemForm,
  actionItemFormErrorText,
  buildActionItemMemberLabels,
  hasVisibleActionItemTitle,
  normalizeActionItemAssigneeId,
  normalizeActionItemAttendeeOptions,
  sanitizeActionItemDisplayText,
} = await import('../src/screens/meetings/ActionItemForm.tsx');

type FormProps = Parameters<typeof ActionItemForm>[0];

const t = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');

const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const USER_ORPHAN = '00000000-0000-4000-8000-000000000199';

function makeProps(overrides: Partial<FormProps> = {}): FormProps {
  return {
    mode: 'create',
    title: 'Gửi báo giá cho khách hàng',
    who: 'Lan',
    whoUserId: null,
    when: 'Thứ Sáu tuần này',
    whenDate: '2026-12-25',
    attendeeOptions: [USER_1, USER_2],
    orgMembers: [
      { userId: USER_1, displayName: 'Nguyễn Thị Lan', email: 'lan@example.test' },
      { userId: USER_2, displayName: null, email: 'minh@example.test' },
    ],
    busy: false,
    reloading: false,
    isReadOnly: false,
    showReload: false,
    lockedOut: false,
    errorText: null,
    onChangeTitle: vi.fn(),
    onChangeWho: vi.fn(),
    onChangeWhoUserId: vi.fn(),
    onChangeWhen: vi.fn(),
    onChangeWhenDate: vi.fn(),
    onSubmit: vi.fn(),
    onCancel: vi.fn(),
    onReloadLatest: vi.fn(),
    ...overrides,
  };
}

function materializeTree(node: ReactNode): ReactNode {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    return node.map((child) => materializeTree(child));
  }
  if (!isValidElement(node)) return node;
  const props = node.props as Record<string, unknown>;
  if (typeof node.type === 'function' && !STUB_SET.has(node.type)) {
    const rendered = (node.type as (p: Record<string, unknown>) => ReactNode)(props);
    return materializeTree(rendered);
  }
  if ('children' in props) {
    return Object.assign({}, node, {
      props: {
        ...props,
        children: materializeTree(props['children'] as ReactNode),
      },
    });
  }
  return node;
}

function findElementsByType(
  node: ReactNode,
  component: unknown,
): Array<ReactElement<Record<string, unknown>>> {
  const out: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (cur: ReactNode) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const child of cur) visit(child);
      return;
    }
    if (!isValidElement(cur)) return;
    if (cur.type === component) {
      out.push(cur as ReactElement<Record<string, unknown>>);
    }
    const props = cur.props as Record<string, unknown>;
    if ('children' in props) visit(props['children'] as ReactNode);
  };
  visit(node);
  return out;
}

function findViews(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.View);
}

function findTextInputs(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.TextInput);
}

function findChoiceChips(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.ChoiceChip);
}

function findPrimaryButtons(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.PrimaryButton);
}

function findSecondaryButtons(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.SecondaryButton);
}

function findBanners(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.Banner);
}

function findBodyTexts(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Body)
    .map((el) => el.props['children'])
    .filter((child): child is string => typeof child === 'string');
}

function pressElement(el: ReactElement<Record<string, unknown>> | undefined): void {
  if (!el) {
    throw new Error('Expected interactive element to be present');
  }
  const onPress = el.props['onPress'];
  if (typeof onPress !== 'function') {
    throw new Error('Expected element to have an onPress function');
  }
  (onPress as () => void)();
}

function submitEditing(el: ReactElement<Record<string, unknown>> | undefined): void {
  if (!el) {
    throw new Error('Expected TextInput element to be present');
  }
  const onSubmitEditing = el.props['onSubmitEditing'];
  if (typeof onSubmitEditing !== 'function') {
    throw new Error('Expected TextInput element to have an onSubmitEditing function');
  }
  (onSubmitEditing as () => void)();
}

function attachFocusMock(
  el: ReactElement<Record<string, unknown>> | undefined,
  focus: () => void,
): void {
  if (!el) {
    throw new Error('Expected TextInput element to be present');
  }
  const ref = el.props['ref'];
  if (!ref || typeof ref !== 'object' || !('current' in ref)) {
    throw new Error('Expected TextInput element to have a ref object');
  }
  (ref as { current: unknown }).current = { focus };
}

function createFormDriver() {
  function render(props: FormProps): ReactNode {
    hookDriver.mounted = true;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    const rawTree = ActionItemForm(props);
    const tree = materializeTree(rawTree);

    const pending = hookDriver.pendingEffects.splice(0);
    for (const item of pending) {
      const prev = hookDriver.effects[item.idx];
      if (prev && typeof prev.cleanup === 'function') {
        prev.cleanup();
      }
      const cleanup = item.effect();
      hookDriver.effects[item.idx] = { deps: item.deps, cleanup };
    }
    return tree;
  }

  function unmount(): void {
    hookDriver.mounted = false;
    for (let i = 0; i < hookDriver.effects.length; i += 1) {
      const rec = hookDriver.effects[i];
      if (rec && typeof rec.cleanup === 'function') {
        rec.cleanup();
      }
    }
    hookDriver.refs = [];
    hookDriver.memos = [];
    hookDriver.effects = [];
    hookDriver.pendingEffects = [];
  }

  return { render, unmount };
}

beforeEach(() => {
  hookDriver.refs = [];
  hookDriver.refCursor = 0;
  hookDriver.memos = [];
  hookDriver.memoCursor = 0;
  hookDriver.effects = [];
  hookDriver.effectCursor = 0;
  hookDriver.pendingEffects = [];
  hookDriver.mounted = false;
});

afterEach(() => {
  for (let i = 0; i < hookDriver.effects.length; i += 1) {
    const rec = hookDriver.effects[i];
    if (rec && typeof rec.cleanup === 'function') {
      rec.cleanup();
    }
  }
  hookDriver.refs = [];
  hookDriver.memos = [];
  hookDriver.effects = [];
  hookDriver.pendingEffects = [];
  hookDriver.mounted = false;
});

describe('ActionItemForm pure helpers (#10554)', () => {
  it('sanitizes C0/C1 controls, NUL, bidi overrides/isolates, lone surrogates, and newlines while preserving Vietnamese and emoji', () => {
    expect(sanitizeActionItemDisplayText(null)).toBe('');
    expect(sanitizeActionItemDisplayText(undefined)).toBe('');
    expect(sanitizeActionItemDisplayText('   \t\r\n  ')).toBe('');
    expect(sanitizeActionItemDisplayText('\u0000\u0007\u001b\u007f\u009f')).toBe('');
    expect(
      sanitizeActionItemDisplayText('\u202e\u2066\u2069\u200b\u200c\u200e\u200f\u061c\u00ad\u2060\ufeff'),
    ).toBe('');
    expect(sanitizeActionItemDisplayText('\ud800')).toBe('');
    expect(sanitizeActionItemDisplayText('\udfff')).toBe('');
    expect(sanitizeActionItemDisplayText('\udfff\ud800')).toBe('');
    expect(sanitizeActionItemDisplayText('\u2800\u3164\uffa0\u{e0020}')).toBe('');
    expect(
      sanitizeActionItemDisplayText('  \u202eNguyễn\n\tThị\u0000 Lan\u2028📋\ud800  '),
    ).toBe('Nguyễn Thị Lan 📋');
  });

  it('rejects invisible, NUL, control, bidi, and lone-surrogate-only titles in hasVisibleActionItemTitle', () => {
    expect(hasVisibleActionItemTitle('')).toBe(false);
    expect(hasVisibleActionItemTitle('   \n\t  ')).toBe(false);
    expect(hasVisibleActionItemTitle('\u0000')).toBe(false);
    expect(hasVisibleActionItemTitle('\u0000\u001f\u007f\u009f')).toBe(false);
    expect(hasVisibleActionItemTitle('\u202e\u2066\u200b\u200c\u200d\ufeff\u00ad\u2060')).toBe(false);
    expect(hasVisibleActionItemTitle('\u2800\u3164\uffa0\u{e0020}')).toBe(false);
    expect(hasVisibleActionItemTitle('\ud800')).toBe(false);
    expect(hasVisibleActionItemTitle('\udfff')).toBe(false);
    expect(hasVisibleActionItemTitle('\udfff\ud800')).toBe(false);
    expect(hasVisibleActionItemTitle('\u0000Gửi hợp đồng\u202e')).toBe(true);
    expect(hasVisibleActionItemTitle('📋')).toBe(true);
  });

  it('normalizes assignee IDs and treats blank or control-only values as null', () => {
    expect(normalizeActionItemAssigneeId(null)).toBeNull();
    expect(normalizeActionItemAssigneeId(undefined)).toBeNull();
    expect(normalizeActionItemAssigneeId('')).toBeNull();
    expect(normalizeActionItemAssigneeId('   \t\n  ')).toBeNull();
    expect(normalizeActionItemAssigneeId('\u0000\u202e\ud800')).toBeNull();
    expect(normalizeActionItemAssigneeId(`  ${USER_1}\u200b\n`)).toBe(USER_1);
  });

  it('builds sanitized memberLabelsById skipping blank userIds and never falling back to raw UUIDs', () => {
    const unknown = t('meetings.detail.actionItem.unknownMember');
    const labels = buildActionItemMemberLabels(
      [
        { userId: '   ', displayName: 'Should Skip', email: 'skip@example.test' },
        { userId: '\u0000\u202e', displayName: 'Also Skip', email: null },
        {
          userId: `  ${USER_1.toUpperCase()}  `,
          displayName: '\u202eNguyễn\nLan\u0000\ud800',
          email: 'lan@example.test',
        },
        {
          userId: USER_2,
          displayName: '\u202e\u0000\n   ',
          email: ' \u2066minh@example.test\u2069 ',
        },
        {
          userId: USER_ORPHAN,
          displayName: '\u200b\udfff',
          email: '   \u0000  ',
        },
      ],
      unknown,
    );

    expect(labels.size).toBe(3);
    expect(labels.get(USER_1.toLowerCase())).toBe('Nguyễn Lan');
    expect(labels.get(USER_2.toLowerCase())).toBe('minh@example.test');
    expect(labels.get(USER_ORPHAN.toLowerCase())).toBe(unknown);
    expect(labels.get(USER_ORPHAN.toLowerCase())).not.toContain(USER_ORPHAN);
  });

  it('upgrades fallback member label when a later duplicate member entry carries a real name', () => {
    const unknown = t('meetings.detail.actionItem.unknownMember');
    const labels = buildActionItemMemberLabels(
      [
        { userId: USER_1, displayName: null, email: null },
        { userId: USER_1.toUpperCase(), displayName: 'Trần Minh', email: null },
        { userId: USER_1, displayName: 'Second Name', email: null },
      ],
      unknown,
    );

    expect(labels.get(USER_1.toLowerCase())).toBe('Trần Minh');
  });

  it('deduplicates attendeeOptions case-insensitively, drops blanks, and appends orphaned active whoUserId', () => {
    const normalized = normalizeActionItemAttendeeOptions(
      ['', '   ', '\u0000\u202e', `  ${USER_1} `, USER_1.toUpperCase(), USER_2],
      `  ${USER_ORPHAN}  `,
    );
    expect(normalized).toEqual([USER_1, USER_2, USER_ORPHAN]);

    // Case-variant active whoUserId already present in attendeeOptions must not duplicate.
    const dedupedActive = normalizeActionItemAttendeeOptions(
      [USER_1, USER_2],
      USER_1.toUpperCase(),
    );
    expect(dedupedActive).toEqual([USER_1, USER_2]);

    // Whitespace or control-only whoUserId must not append a bogus chip.
    const blankActive = normalizeActionItemAttendeeOptions([USER_1], '  \u202e\u0000  ');
    expect(blankActive).toEqual([USER_1]);
  });

  it('maps all known ActionItemFormBuildError codes and safely falls back on unknown runtime keys', () => {
    expect(actionItemFormErrorText('title-empty')).toBe(
      t('meetings.detail.actionItem.validation.titleEmpty'),
    );
    expect(actionItemFormErrorText('title-too-long')).toBe(
      t('meetings.detail.actionItem.validation.titleTooLong', {
        max: String(ACTION_ITEM_TITLE_MAX),
      }),
    );
    expect(actionItemFormErrorText('who-too-long')).toBe(
      t('meetings.detail.actionItem.validation.whoTooLong', {
        max: String(ACTION_ITEM_TEXT_MAX),
      }),
    );
    expect(actionItemFormErrorText('when-too-long')).toBe(
      t('meetings.detail.actionItem.validation.whenTooLong', {
        max: String(ACTION_ITEM_TEXT_MAX),
      }),
    );
    expect(actionItemFormErrorText('invalid-date')).toBe(
      t('meetings.detail.actionItem.validation.invalidDate'),
    );
    expect(actionItemFormErrorText('invalid-meeting')).toBe(t('meetings.detail.error.invalidInput'));
    expect(actionItemFormErrorText('invalid-item')).toBe(t('meetings.detail.error.invalidInput'));
    expect(actionItemFormErrorText('invalid-assignee')).toBe(
      t('meetings.detail.error.invalidInput'),
    );
    expect(actionItemFormErrorText('unexpected-runtime-error' as ActionItemFormBuildError)).toBe(
      t('meetings.detail.error.invalidInput'),
    );
  });
});

describe('ActionItemForm Requirement 1: synchronous double-tap press locks (#10554)', () => {
  it('blocks rapid double-tap on Submit and overlapping Cancel until busy transitions back to false', () => {
    const driver = createFormDriver();
    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    const tree = driver.render(makeProps({ onSubmit, onCancel }));

    const submitBtn = findPrimaryButtons(tree)[0];
    const cancelBtn = findSecondaryButtons(tree)[0];

    pressElement(submitBtn);
    pressElement(submitBtn);
    pressElement(cancelBtn);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(0);

    // While busy is true, lock remains active.
    const busyTree = driver.render(makeProps({ onSubmit, onCancel, busy: true }));
    pressElement(findPrimaryButtons(busyTree)[0]);
    pressElement(findSecondaryButtons(busyTree)[0]);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(0);

    // Once busy returns to false, lock resets so the user can submit again.
    const settledTree = driver.render(makeProps({ onSubmit, onCancel, busy: false }));
    pressElement(findPrimaryButtons(settledTree)[0]);
    expect(onSubmit).toHaveBeenCalledTimes(2);

    driver.unmount();
  });

  it('resets actionLockRef when errorText, mode, or showReload changes while not busy/reloading', () => {
    const driver = createFormDriver();
    const onSubmit = vi.fn();
    const tree = driver.render(makeProps({ onSubmit, errorText: null }));

    pressElement(findPrimaryButtons(tree)[0]);
    pressElement(findPrimaryButtons(tree)[0]);
    expect(onSubmit).toHaveBeenCalledTimes(1);

    // Client-side validation error arrives without toggling busy.
    const errTree = driver.render(
      makeProps({ onSubmit, errorText: t('meetings.detail.actionItem.validation.invalidDate') }),
    );
    pressElement(findPrimaryButtons(errTree)[0]);
    expect(onSubmit).toHaveBeenCalledTimes(2);

    // Switching mode resets the lock as well.
    const editTree = driver.render(
      makeProps({
        mode: 'edit',
        onSubmit,
        errorText: t('meetings.detail.actionItem.validation.invalidDate'),
      }),
    );
    pressElement(findPrimaryButtons(editTree)[0]);
    expect(onSubmit).toHaveBeenCalledTimes(3);

    driver.unmount();
  });

  it('blocks rapid double-tap on Reload and overlapping Cancel until reloading transitions back to false', () => {
    const driver = createFormDriver();
    const onReloadLatest = vi.fn();
    const onCancel = vi.fn();
    const base = makeProps({
      mode: 'edit',
      showReload: true,
      lockedOut: false,
      reloading: false,
      onReloadLatest,
      onCancel,
    });
    const tree = driver.render(base);

    const reloadBtn = findPrimaryButtons(tree)[0];
    const cancelBtn = findSecondaryButtons(tree)[0];
    expect(reloadBtn?.props['label']).toBe(t('meetings.detail.actionItem.reloadButton'));

    pressElement(reloadBtn);
    pressElement(reloadBtn);
    pressElement(cancelBtn);
    expect(onReloadLatest).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(0);

    // Transition reloading true -> false resets lock.
    driver.render({ ...base, reloading: true });
    const afterReloadTree = driver.render({ ...base, reloading: false });
    pressElement(findPrimaryButtons(afterReloadTree)[0]);
    expect(onReloadLatest).toHaveBeenCalledTimes(2);

    driver.unmount();
  });

  it('blocks rapid double-tap on Cancel and overlapping Submit', () => {
    const driver = createFormDriver();
    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    const tree = driver.render(makeProps({ onSubmit, onCancel }));

    const submitBtn = findPrimaryButtons(tree)[0];
    const cancelBtn = findSecondaryButtons(tree)[0];

    pressElement(cancelBtn);
    pressElement(cancelBtn);
    pressElement(submitBtn);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledTimes(0);

    driver.unmount();
  });

  it('holds lock across async Promise settlement, releases on settle, and recovers immediately on sync throw', async () => {
    const driver = createFormDriver();
    const deferred = createDeferred<void>();
    const onSubmit = vi.fn(() => deferred.promise);
    const tree = driver.render(makeProps({ onSubmit }));

    const submitBtn = findPrimaryButtons(tree)[0];
    pressElement(submitBtn);
    pressElement(submitBtn);
    expect(onSubmit).toHaveBeenCalledTimes(1);

    deferred.resolve();
    await Promise.resolve();
    await Promise.resolve();

    pressElement(submitBtn);
    expect(onSubmit).toHaveBeenCalledTimes(2);

    // Sync throw releases lock immediately instead of wedging the form.
    const throwingSubmit = vi.fn(() => {
      throw new Error('sync boom');
    });
    const throwTree = driver.render(makeProps({ mode: 'edit', onSubmit: throwingSubmit }));
    const throwBtn = findPrimaryButtons(throwTree)[0];
    expect(() => pressElement(throwBtn)).toThrow('sync boom');
    expect(() => pressElement(throwBtn)).toThrow('sync boom');
    expect(throwingSubmit).toHaveBeenCalledTimes(2);

    driver.unmount();
  });

  it('releases void callbacks on microtask when props stay unchanged so repeated validation errors never wedge Cancel or chips', async () => {
    const driver = createFormDriver();
    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    const onChangeWhoUserId = vi.fn();
    const sameError = t('meetings.detail.actionItem.validation.invalidDate');
    const tree = driver.render(
      makeProps({
        errorText: sameError,
        onSubmit,
        onCancel,
        onChangeWhoUserId,
      }),
    );

    const submitBtn = findPrimaryButtons(tree)[0];
    const cancelBtn = findSecondaryButtons(tree)[0];
    const attendeeChip = findChoiceChips(tree)[1];

    // Same-tick rapid double-tap and overlapping Cancel/chip presses are blocked synchronously.
    pressElement(submitBtn);
    pressElement(submitBtn);
    pressElement(cancelBtn);
    pressElement(attendeeChip);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(0);
    expect(onChangeWhoUserId).toHaveBeenCalledTimes(0);

    // After microtask settles with busy/reloading still false, form is unlocked without needing a prop change.
    await Promise.resolve();
    pressElement(attendeeChip);
    expect(onChangeWhoUserId).toHaveBeenCalledTimes(1);
    pressElement(cancelBtn);
    expect(onCancel).toHaveBeenCalledTimes(1);

    driver.unmount();
  });

  it('guards stale captured press handlers against live isReadOnly and lockedOut flips', () => {
    const driver = createFormDriver();
    const onSubmit = vi.fn();
    const onReloadLatest = vi.fn();
    const onChangeWhoUserId = vi.fn();

    const createTree = driver.render(
      makeProps({ mode: 'create', onSubmit, onChangeWhoUserId }),
    );
    const staleSubmit = findPrimaryButtons(createTree)[0];
    const staleChip = findChoiceChips(createTree)[1];

    driver.render(
      makeProps({ mode: 'create', isReadOnly: true, onSubmit, onChangeWhoUserId }),
    );
    pressElement(staleSubmit);
    pressElement(staleChip);
    expect(onSubmit).toHaveBeenCalledTimes(0);
    expect(onChangeWhoUserId).toHaveBeenCalledTimes(0);

    const reloadTree = driver.render(
      makeProps({
        mode: 'edit',
        showReload: true,
        lockedOut: false,
        onReloadLatest,
      }),
    );
    const staleReload = findPrimaryButtons(reloadTree)[0];

    driver.render(
      makeProps({
        mode: 'edit',
        showReload: true,
        lockedOut: true,
        onReloadLatest,
      }),
    );
    pressElement(staleReload);
    expect(onReloadLatest).toHaveBeenCalledTimes(0);

    driver.unmount();
  });
});

describe('ActionItemForm Requirement 2: sanitized labels, deduped attendees, and orphan whoUserId (#10554)', () => {
  it('deduplicates case-variant attendeeOptions, sanitizes member labels, and renders orphaned whoUserId visibly and clearably', () => {
    const driver = createFormDriver();
    const onChangeWhoUserId = vi.fn();
    const unknown = t('meetings.detail.actionItem.unknownMember');
    const tree = driver.render(
      makeProps({
        attendeeOptions: ['', '   ', USER_1, USER_1.toUpperCase(), USER_2],
        whoUserId: USER_ORPHAN,
        orgMembers: [
          {
            userId: USER_1,
            displayName: '\u202eNguyễn\nLan\u0000',
            email: 'lan@example.test',
          },
          {
            userId: USER_2,
            displayName: '   ',
            email: 'minh@example.test\r\n',
          },
        ],
        onChangeWhoUserId,
      }),
    );

    const chips = findChoiceChips(tree);
    // Unassigned + USER_1 (deduped) + USER_2 + USER_ORPHAN = 4 chips.
    expect(chips).toHaveLength(4);
    expect(chips[0]?.props['label']).toBe(t('meetings.detail.actionItem.noAttendee'));
    expect(chips[0]?.props['selected']).toBe(false);
    expect(chips[1]?.props['label']).toBe('Nguyễn Lan');
    expect(chips[1]?.props['selected']).toBe(false);
    expect(chips[2]?.props['label']).toBe('minh@example.test');
    expect(chips[2]?.props['selected']).toBe(false);
    expect(chips[3]?.props['label']).toBe(unknown);
    expect(chips[3]?.props['label']).not.toContain(USER_ORPHAN);
    expect(chips[3]?.props['selected']).toBe(true);

    // User can clear the orphaned assignee by tapping Unassigned, or pick a normalized attendee ID.
    pressElement(chips[0]);
    expect(onChangeWhoUserId).toHaveBeenCalledWith(null);
    pressElement(chips[1]);
    expect(onChangeWhoUserId).toHaveBeenCalledWith(USER_1);

    driver.unmount();
  });

  it('selects Unassigned when whoUserId is empty or whitespace-only and matches case-variant selected attendee once', () => {
    const driver = createFormDriver();
    const blankWhoTree = driver.render(
      makeProps({
        attendeeOptions: [USER_1],
        whoUserId: '   \u200b  ',
      }),
    );
    const blankChips = findChoiceChips(blankWhoTree);
    expect(blankChips).toHaveLength(2);
    expect(blankChips[0]?.props['selected']).toBe(true);
    expect(blankChips[1]?.props['selected']).toBe(false);

    const upperWhoTree = driver.render(
      makeProps({
        attendeeOptions: [USER_1, USER_1.toUpperCase()],
        whoUserId: USER_1.toUpperCase(),
      }),
    );
    const upperChips = findChoiceChips(upperWhoTree);
    expect(upperChips).toHaveLength(2);
    expect(upperChips[0]?.props['selected']).toBe(false);
    expect(upperChips[1]?.props['selected']).toBe(true);

    driver.unmount();
  });
});

describe('ActionItemForm Requirement 3 & 4: invisible titles, Reload lockedOut guard, and sanitized errorText (#10554)', () => {
  it('disables submit for NUL, bidi, control, and lone-surrogate-only titles and enables for visible titles', () => {
    const driver = createFormDriver();
    const onSubmit = vi.fn();

    for (const badTitle of ['', '   ', '\u0000', '\u202e\u2066\u200b\ufeff', '\ud800']) {
      const tree = driver.render(makeProps({ title: badTitle, onSubmit }));
      const submitBtn = findPrimaryButtons(tree)[0];
      expect(submitBtn?.props['disabled']).toBe(true);
      pressElement(submitBtn);
    }
    expect(onSubmit).toHaveBeenCalledTimes(0);

    const goodTree = driver.render(makeProps({ title: '\u0000Gửi biên bản\u202e', onSubmit }));
    const goodBtn = findPrimaryButtons(goodTree)[0];
    expect(goodBtn?.props['disabled']).toBe(false);
    pressElement(goodBtn);
    expect(onSubmit).toHaveBeenCalledTimes(1);

    driver.unmount();
  });

  it('sanitizes errorText before rendering danger Banner and hides blank or bidi-only errors', () => {
    const driver = createFormDriver();

    for (const emptyErr of [null, '', '   \n\t  ', '\u202e\u0000\u200b\ud800']) {
      const tree = driver.render(makeProps({ errorText: emptyErr }));
      expect(findBanners(tree)).toHaveLength(0);
    }

    const dirtyErrTree = driver.render(
      makeProps({ errorText: '  \u202eNgày hạn\nkhông hợp lệ\u0000\ud800  ' }),
    );
    expect(findBanners(dirtyErrTree)).toHaveLength(1);
    expect(findBanners(dirtyErrTree)[0]?.props['tone']).toBe('danger');
    expect(findBodyTexts(dirtyErrTree)).toEqual(['Ngày hạn không hợp lệ']);

    driver.unmount();
  });

  it('keeps Cancel enabled while lockedOut or isReadOnly and disables Reload when lockedInputs is true', () => {
    const driver = createFormDriver();

    const readOnlyReloadTree = driver.render(
      makeProps({
        mode: 'edit',
        showReload: true,
        isReadOnly: true,
        lockedOut: false,
      }),
    );
    expect(findPrimaryButtons(readOnlyReloadTree)[0]?.props['disabled']).toBe(true);
    expect(findSecondaryButtons(readOnlyReloadTree)[0]?.props['disabled']).toBe(false);

    const lockedOutTree = driver.render(
      makeProps({
        mode: 'edit',
        showReload: true,
        isReadOnly: false,
        lockedOut: true,
      }),
    );
    expect(findPrimaryButtons(lockedOutTree)[0]?.props['label']).toBe(
      t('meetings.detail.actionItem.saveButton'),
    );
    expect(findPrimaryButtons(lockedOutTree)[0]?.props['disabled']).toBe(true);
    expect(findSecondaryButtons(lockedOutTree)[0]?.props['disabled']).toBe(false);

    driver.unmount();
  });
});

describe('ActionItemForm Requirement 5: mobile accessibility semantics and keyboard flow (#10554)', () => {
  it('wraps attendee chips in accessibilityRole="radiogroup" with localized label', () => {
    const driver = createFormDriver();
    const tree = driver.render(makeProps());
    const radioGroups = findViews(tree).filter(
      (view) => view.props['accessibilityRole'] === 'radiogroup',
    );
    expect(radioGroups).toHaveLength(1);
    expect(radioGroups[0]?.props['accessibilityLabel']).toBe(
      t('meetings.detail.actionItem.attendeeLabel'),
    );
    expect(radioGroups[0]?.props['accessible']).toBeUndefined();

    driver.unmount();
  });

  it('sets accessibilityState, returnKeyType, and onSubmitEditing focus/submit chain on all 4 TextInputs', () => {
    const driver = createFormDriver();
    const onSubmit = vi.fn();
    const tree = driver.render(makeProps({ onSubmit }));

    const inputs = findTextInputs(tree);
    expect(inputs).toHaveLength(4);

    const [titleInput, whoInput, whenInput, whenDateInput] = inputs;
    expect(titleInput?.props['accessibilityState']).toEqual({ disabled: false });
    expect(whoInput?.props['accessibilityState']).toEqual({ disabled: false });
    expect(whenInput?.props['accessibilityState']).toEqual({ disabled: false });
    expect(whenDateInput?.props['accessibilityState']).toEqual({ disabled: false });

    expect(titleInput?.props['returnKeyType']).toBe('next');
    expect(whoInput?.props['returnKeyType']).toBe('next');
    expect(whenInput?.props['returnKeyType']).toBe('next');
    expect(whenDateInput?.props['returnKeyType']).toBe('done');

    const whoFocus = vi.fn();
    const whenFocus = vi.fn();
    const whenDateFocus = vi.fn();
    attachFocusMock(whoInput, whoFocus);
    attachFocusMock(whenInput, whenFocus);
    attachFocusMock(whenDateInput, whenDateFocus);

    submitEditing(titleInput);
    submitEditing(whoInput);
    submitEditing(whenInput);
    expect(whoFocus).toHaveBeenCalledTimes(1);
    expect(whenFocus).toHaveBeenCalledTimes(1);
    expect(whenDateFocus).toHaveBeenCalledTimes(1);

    // Pressing done on whenDate submits once and respects the double-tap lock.
    submitEditing(whenDateInput);
    submitEditing(whenDateInput);
    expect(onSubmit).toHaveBeenCalledTimes(1);

    // Locked inputs expose accessibilityState={{ disabled: true }} and ignore focus/submit chaining.
    const lockedTree = driver.render(makeProps({ isReadOnly: true, onSubmit }));
    const lockedInputs = findTextInputs(lockedTree);
    for (const input of lockedInputs) {
      expect(input.props['editable']).toBe(false);
      expect(input.props['accessibilityState']).toEqual({ disabled: true });
    }
    submitEditing(lockedInputs[0]);
    submitEditing(lockedInputs[3]);
    expect(whoFocus).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledTimes(1);

    driver.unmount();
  });

  it('preserves SPDX header, zero timers, zero accessible={true}, zero em dashes, and Vy-only coworker guardrails', () => {
    const source = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'meetings', 'ActionItemForm.tsx'),
      'utf8',
    );
    expect(source.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(source).not.toContain('accessible={true}');
    expect(source).not.toContain('\u2014');
    expect(source).not.toMatch(/\bset(?:Timeout|Interval)\b/);
    expect(source).not.toMatch(/\bconsole\.(?:log|warn|error|info|debug)\b/);
    expect(source).not.toMatch(/\b(?:Hỏi|Ask)\s+(?:Ly|Uy|Dy|My|Ty|Vy)\b/u);
  });
});
