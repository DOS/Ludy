// SPDX-License-Identifier: AGPL-3.0-only
// Unit and behavioral regression tests for Mobile MeetingsOrgTemplatesTab (#10599):
// 1. Role-revocation, tenant-clear (query.data reset), and server-reconciliation teardown.
// 2. Synchronous actingRef tap locks, valid index bounds, active capacity re-check in handleSave, and single-Alert guard.
// 3. Functional setDraftSections updaters preserving batched rapid edits/adds/removes/reorders.
// 4. Unicode NFC duplicate detection, code-point slicing without splitting surrogate pairs, and bidi/control sanitization.
// 5. Accessible >= 44px section controls with section-index labels, alert/live-region duplicate error, and templates error copy.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import type { MinutesTemplateView } from '../src/screens/meetings/model.ts';
import {
  SECTION_HINT_MAX,
  SECTION_TITLE_MAX,
  SECTIONS_MAX,
  SECTIONS_MIN,
  TEMPLATE_NAME_MAX,
  TEMPLATES_ACTIVE_MAX,
} from '../src/screens/meetings/slice3z-model.ts';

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

interface AlertButtonArg {
  text?: string;
  onPress?: () => void;
}

interface AlertOptionsArg {
  cancelable?: boolean;
  onDismiss?: () => void;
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
  states: [] as unknown[],
  stateCursor: 0,
  refs: [] as Array<{ current: unknown }>,
  refCursor: 0,
  memos: [] as MemoRecord[],
  memoCursor: 0,
  effects: [] as Array<EffectRecord | undefined>,
  effectCursor: 0,
  pendingEffects: [] as PendingEffect[],
  dirty: false,
}));

const alertMock = vi.hoisted(() => ({
  alert: vi.fn<
    (
      title: string,
      message?: string,
      buttons?: AlertButtonArg[],
      options?: AlertOptionsArg,
    ) => void
  >(),
}));

const stubComponents = vi.hoisted(() => {
  const ActivityIndicator = (_props: Record<string, unknown>): ReactNode => null;
  const Text = (_props: Record<string, unknown>): ReactNode => null;
  const TextInput = (_props: Record<string, unknown>): ReactNode => null;
  const View = (_props: Record<string, unknown>): ReactNode => null;
  const Banner = (_props: Record<string, unknown>): ReactNode => null;
  const Body = (_props: Record<string, unknown>): ReactNode => null;
  const ChoiceChip = (_props: Record<string, unknown>): ReactNode => null;
  const DangerButton = (_props: Record<string, unknown>): ReactNode => null;
  const LinkButton = (_props: Record<string, unknown>): ReactNode => null;
  const PrimaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const SecondaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const SectionHeading = (_props: Record<string, unknown>): ReactNode => null;
  return {
    ActivityIndicator,
    Text,
    TextInput,
    View,
    Banner,
    Body,
    ChoiceChip,
    DangerButton,
    LinkButton,
    PrimaryButton,
    SecondaryButton,
    SectionHeading,
  };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (<S,>(initialState?: S | (() => S)) => {
      const idx = hookDriver.stateCursor++;
      if (idx >= hookDriver.states.length) {
        hookDriver.states.push(
          typeof initialState === 'function' ? (initialState as () => S)() : initialState,
        );
      }
      const setState = (action: S | ((prev: S) => S)) => {
        const prev = hookDriver.states[idx] as S;
        const next = typeof action === 'function' ? (action as (p: S) => S)(prev) : action;
        if (!Object.is(prev, next)) {
          hookDriver.states[idx] = next;
          hookDriver.dirty = true;
        }
      };
      return [hookDriver.states[idx] as S, setState] as const;
    }) as unknown as typeof actual.useState,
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
  ActivityIndicator: stubComponents.ActivityIndicator,
  Alert: {
    alert: (
      title: string,
      message?: string,
      buttons?: AlertButtonArg[],
      options?: AlertOptionsArg,
    ) => alertMock.alert(title, message, buttons, options),
  },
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
  DangerButton: stubComponents.DangerButton,
  LinkButton: stubComponents.LinkButton,
  PrimaryButton: stubComponents.PrimaryButton,
  SecondaryButton: stubComponents.SecondaryButton,
  SectionHeading: stubComponents.SectionHeading,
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
  MeetingsOrgTemplatesTab,
  buildDuplicateTemplateName,
  normalizeSectionTitleKey,
  sliceByCodePoints,
} = await import('../src/screens/meetings/MeetingsOrgTemplatesTab.tsx');

type TabProps = Parameters<typeof MeetingsOrgTemplatesTab>[0];
type AnyElement = ReactElement<Record<string, unknown>>;

const t = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

function resetHooks() {
  for (const record of hookDriver.effects) {
    if (record && typeof record.cleanup === 'function') {
      record.cleanup();
    }
  }
  hookDriver.states = [];
  hookDriver.stateCursor = 0;
  hookDriver.refs = [];
  hookDriver.refCursor = 0;
  hookDriver.memos = [];
  hookDriver.memoCursor = 0;
  hookDriver.effects = [];
  hookDriver.effectCursor = 0;
  hookDriver.pendingEffects = [];
  hookDriver.dirty = false;
}

function flushEffects() {
  const queue = hookDriver.pendingEffects.splice(0, hookDriver.pendingEffects.length);
  for (const item of queue) {
    const prev = hookDriver.effects[item.idx];
    if (prev && typeof prev.cleanup === 'function') {
      prev.cleanup();
    }
    const cleanup = item.effect();
    hookDriver.effects[item.idx] = { deps: item.deps, cleanup };
  }
}

function renderTab(props: TabProps): ReactNode {
  let tree: ReactNode = null;
  for (let pass = 0; pass < 12; pass += 1) {
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.dirty = false;
    tree = MeetingsOrgTemplatesTab(props);
    flushEffects();
    if (!hookDriver.dirty) {
      break;
    }
  }
  return tree;
}

function collectElements(node: ReactNode, out: AnyElement[] = []): AnyElement[] {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (Array.isArray(node)) {
    for (const child of node) {
      collectElements(child, out);
    }
    return out;
  }
  if (isValidElement(node)) {
    const el = node as AnyElement;
    out.push(el);
    collectElements(el.props.children as ReactNode, out);
  }
  return out;
}

function textContent(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (isValidElement(node)) {
    const el = node as AnyElement;
    return textContent(el.props.children as ReactNode);
  }
  return '';
}

function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style) return {};
  if (Array.isArray(style)) {
    return style.reduce<Record<string, unknown>>((acc, item) => ({ ...acc, ...flattenStyle(item) }), {});
  }
  if (typeof style === 'object') {
    return style as Record<string, unknown>;
  }
  return {};
}

function findAllByType(tree: ReactNode, type: unknown): AnyElement[] {
  return collectElements(tree).filter((el) => el.type === type);
}

function findButton(tree: ReactNode, type: unknown, label: string): AnyElement {
  const found = findAllByType(tree, type).find((el) => el.props.label === label);
  if (!found) {
    throw new Error(`Expected button with label "${label}"`);
  }
  return found;
}

function findInputByLabel(tree: ReactNode, accessibilityLabel: string): AnyElement {
  const found = findAllByType(tree, stubComponents.TextInput).find(
    (el) => el.props.accessibilityLabel === accessibilityLabel,
  );
  if (!found) {
    throw new Error(`Expected TextInput with accessibilityLabel "${accessibilityLabel}"`);
  }
  return found;
}

function makeTemplate(
  id: string,
  overrides: Partial<MinutesTemplateView> = {},
): MinutesTemplateView {
  return {
    id,
    name: `Mẫu ${id}`,
    archived: false,
    sections: [
      { key: `${id}-s1`, title: 'Tổng quan', hint: 'Tóm tắt ngắn gọn' },
      { key: `${id}-s2`, title: 'Quyết định', hint: 'Liệt kê đầu mục' },
    ],
    ...overrides,
  } as MinutesTemplateView;
}

function makeQuery(
  templates: MinutesTemplateView[] | undefined,
  overrides: { isLoading?: boolean; isError?: boolean } = {},
): TabProps['query'] {
  return {
    data: templates === undefined ? undefined : { templates },
    isLoading: overrides.isLoading ?? false,
    isError: overrides.isError ?? false,
  } as unknown as TabProps['query'];
}

function makeProps(overrides: Partial<TabProps> = {}): TabProps {
  return {
    query: makeQuery([makeTemplate('tpl-1'), makeTemplate('tpl-arch', { archived: true })]),
    isReadOnly: false,
    feedback: null,
    onCreate: vi.fn(async () => true),
    onUpdate: vi.fn(async () => true),
    onArchive: vi.fn(async () => true),
    ...overrides,
  };
}

describe('MeetingsOrgTemplatesTab hardening (#10599)', () => {
  beforeEach(() => {
    resetHooks();
    alertMock.alert.mockReset();
  });

  afterEach(() => {
    resetHooks();
  });

  describe('1. Role-revocation, tenant-clear, and server-reconciliation teardown', () => {
    it('resets editor drafts, confirmArchiveId, searchQuery, and filter when query.data clears (org switch / logout)', () => {
      const tpl1 = makeTemplate('tpl-1', { name: 'Họp giao ban' });
      const props = makeProps({ query: makeQuery([tpl1]) });
      let tree = renderTab(props);

      // Populate list filters (non-default 'active'), search query, and archive confirmation.
      const searchInput = findInputByLabel(tree, t('meetings.admin.templates.search'));
      (searchInput.props.onChangeText as (v: string) => void)('giao ban');
      const activeChip = findButton(tree, stubComponents.ChoiceChip, t('meetings.admin.templates.active'));
      (activeChip.props.onPress as () => void)();
      tree = renderTab(props);
      expect(
        findButton(tree, stubComponents.ChoiceChip, t('meetings.admin.templates.active')).props.selected,
      ).toBe(true);

      const archiveBtn = findButton(tree, stubComponents.SecondaryButton, t('meetings.admin.templates.archive'));
      (archiveBtn.props.onPress as () => void)();
      tree = renderTab(props);
      expect(textContent(tree)).toContain(t('meetings.admin.templates.archiveConfirmTitle'));

      // Clear query.data while confirmArchiveId, searchQuery, and filter === 'active' are active.
      tree = renderTab(makeProps({ query: makeQuery(undefined) }));
      expect(findInputByLabel(tree, t('meetings.admin.templates.search')).props.value).toBe('');
      expect(
        findButton(
          tree,
          stubComponents.ChoiceChip,
          t('meetings.admin.links.filterAll', { count: '0' }),
        ).props.selected,
      ).toBe(true);
      expect(
        findButton(tree, stubComponents.ChoiceChip, t('meetings.admin.templates.active')).props.selected,
      ).toBe(false);

      // Re-populate with org A, verify confirmArchiveId was cleared, then open create editor with draft content.
      tree = renderTab(props);
      expect(textContent(tree)).not.toContain(t('meetings.admin.templates.archiveConfirmTitle'));

      const addBtn = findButton(tree, stubComponents.PrimaryButton, t('meetings.admin.templates.add'));
      (addBtn.props.onPress as () => void)();
      tree = renderTab(props);

      const nameInput = findInputByLabel(tree, t('meetings.admin.templates.name'));
      (nameInput.props.onChangeText as (v: string) => void)('Bản nháp mật công ty A');
      tree = renderTab(props);
      expect(findInputByLabel(tree, t('meetings.admin.templates.name')).props.value).toBe(
        'Bản nháp mật công ty A',
      );

      // Simulate logout / org switch clearing query.data while editing.
      const clearedProps = makeProps({ query: makeQuery(undefined) });
      tree = renderTab(clearedProps);

      // Must exit editor back to list with clean defaults.
      expect(textContent(tree)).toContain(t('meetings.admin.templates.title'));
      expect(findInputByLabel(tree, t('meetings.admin.templates.search')).props.value).toBe('');

      // When new org data arrives, opening Add has zero leaked draft.
      const orgBProps = makeProps({ query: makeQuery([makeTemplate('tpl-1', { name: 'Mẫu công ty B' })]) });
      tree = renderTab(orgBProps);
      expect(textContent(tree)).not.toContain(t('meetings.admin.templates.archiveConfirmTitle'));

      (findButton(tree, stubComponents.PrimaryButton, t('meetings.admin.templates.add')).props.onPress as () => void)();
      tree = renderTab(orgBProps);
      expect(findInputByLabel(tree, t('meetings.admin.templates.name')).props.value).toBe('');
    });

    it('exits create and active-edit forms and wipes draft state when isReadOnly flips to true', () => {
      const tpl1 = makeTemplate('tpl-1', { name: 'Mẫu bán hàng' });
      const props = makeProps({ query: makeQuery([tpl1]), isReadOnly: false });
      let tree = renderTab(props);

      // Case A: creating a new template.
      (findButton(tree, stubComponents.PrimaryButton, t('meetings.admin.templates.add')).props.onPress as () => void)();
      tree = renderTab(props);
      (findInputByLabel(tree, t('meetings.admin.templates.name')).props.onChangeText as (v: string) => void)(
        'Nháp tạo mới',
      );
      tree = renderTab(props);

      tree = renderTab({ ...props, isReadOnly: true });
      expect(textContent(tree)).toContain(t('meetings.admin.templates.title'));

      // Re-grant write role and verify draft was wiped.
      tree = renderTab({ ...props, isReadOnly: false });
      (findButton(tree, stubComponents.PrimaryButton, t('meetings.admin.templates.add')).props.onPress as () => void)();
      tree = renderTab({ ...props, isReadOnly: false });
      expect(findInputByLabel(tree, t('meetings.admin.templates.name')).props.value).toBe('');

      // Case B: editing an active template.
      (findButton(tree, stubComponents.SecondaryButton, t('meetings.admin.cancel')).props.onPress as () => void)();
      tree = renderTab({ ...props, isReadOnly: false });
      (findButton(tree, stubComponents.SecondaryButton, t('meetings.admin.templates.edit')).props.onPress as () => void)();
      tree = renderTab({ ...props, isReadOnly: false });
      expect(findInputByLabel(tree, t('meetings.admin.templates.name')).props.value).toBe('Mẫu bán hàng');

      tree = renderTab({ ...props, isReadOnly: true });
      expect(textContent(tree)).toContain(t('meetings.admin.templates.title'));
    });

    it('preserves read-only viewing of an archived template when isReadOnly flips to true, and closes if deleted', () => {
      const archivedTpl = makeTemplate('tpl-arch', { name: 'Mẫu cũ', archived: true });
      const props = makeProps({ query: makeQuery([archivedTpl]), isReadOnly: false });
      let tree = renderTab(props);

      (findButton(tree, stubComponents.SecondaryButton, t('meetings.admin.templates.view')).props.onPress as () => void)();
      tree = renderTab(props);
      expect(textContent(tree)).toContain(t('meetings.admin.templates.view'));
      expect(findInputByLabel(tree, t('meetings.admin.templates.name')).props.value).toBe('Mẫu cũ');

      // Flipping isReadOnly to true must keep the read-only archived view open while template exists.
      tree = renderTab({ ...props, isReadOnly: true });
      expect(textContent(tree)).toContain(t('meetings.admin.templates.view'));
      expect(findInputByLabel(tree, t('meetings.admin.templates.name')).props.value).toBe('Mẫu cũ');

      // Removing the archived template from server data must close the viewer cleanly.
      tree = renderTab({ ...props, isReadOnly: true, query: makeQuery([]) });
      expect(textContent(tree)).toContain(t('meetings.admin.templates.title'));
    });

    it('reconciles cleanly when an edited active template is deleted or archived on the server', async () => {
      const onUpdate = vi.fn(async () => true);
      const activeTpl = makeTemplate('tpl-active', { name: 'Mẫu đang dùng', archived: false });
      const props = makeProps({ query: makeQuery([activeTpl]), onUpdate });
      let tree = renderTab(props);

      // Start editing active template, then server archives it.
      (findButton(tree, stubComponents.SecondaryButton, t('meetings.admin.templates.edit')).props.onPress as () => void)();
      tree = renderTab(props);
      expect(textContent(tree)).toContain(t('meetings.admin.templates.edit'));

      const archivedVersion = makeTemplate('tpl-active', { name: 'Mẫu đang dùng', archived: true });
      tree = renderTab({ ...props, query: makeQuery([archivedVersion]) });
      expect(textContent(tree)).toContain(t('meetings.admin.templates.title'));
      expect(onUpdate).not.toHaveBeenCalled();

      // Now edit another active template, then server deletes it.
      const tpl2 = makeTemplate('tpl-2', { name: 'Mẫu sắp xóa', archived: false });
      tree = renderTab({ ...props, query: makeQuery([tpl2]) });
      (findButton(tree, stubComponents.SecondaryButton, t('meetings.admin.templates.edit')).props.onPress as () => void)();
      tree = renderTab({ ...props, query: makeQuery([tpl2]) });
      expect(findInputByLabel(tree, t('meetings.admin.templates.name')).props.value).toBe('Mẫu sắp xóa');

      tree = renderTab({ ...props, query: makeQuery([]) });
      expect(textContent(tree)).toContain(t('meetings.admin.templates.title'));
    });
  });

  describe('2. Synchronous action locks, capacity re-check, and single-Alert guard', () => {
    it('blocks section edits, reorders, and double-saves synchronously via actingRef while save is in flight', async () => {
      const deferred = createDeferred<boolean>();
      const onUpdate = vi.fn(() => deferred.promise);
      const tpl = makeTemplate('tpl-lock', {
        name: 'Mẫu khóa',
        sections: [
          { key: 's1', title: 'Mục một', hint: 'Gợi ý 1' },
          { key: 's2', title: 'Mục hai', hint: 'Gợi ý 2' },
        ],
      });
      const props = makeProps({ query: makeQuery([tpl]), onUpdate });
      let tree = renderTab(props);

      (findButton(tree, stubComponents.SecondaryButton, t('meetings.admin.templates.edit')).props.onPress as () => void)();
      tree = renderTab(props);

      const saveBtn = findButton(tree, stubComponents.PrimaryButton, t('meetings.admin.settings.save'));
      const addSectionBtn = findButton(tree, stubComponents.SecondaryButton, t('meetings.admin.templates.addSection'));
      const cancelBtn = findButton(tree, stubComponents.SecondaryButton, t('meetings.admin.cancel'));
      const linkButtons = findAllByType(tree, stubComponents.LinkButton);
      const moveDownFirst = linkButtons.find(
        (b) => b.props.accessibilityLabel === `${t('meetings.admin.templates.section', { index: '1' })}: ${t('meetings.admin.templates.moveDown')}`,
      )!;
      const removeSecond = linkButtons.find(
        (b) => b.props.accessibilityLabel === `${t('meetings.admin.templates.section', { index: '2' })}: ${t('meetings.admin.templates.remove')}`,
      )!;
      const moveUpSecond = linkButtons.find(
        (b) => b.props.accessibilityLabel === `${t('meetings.admin.templates.section', { index: '2' })}: ${t('meetings.admin.templates.moveUp')}`,
      )!;
      const nameInput = findInputByLabel(tree, t('meetings.admin.templates.name'));

      // Fire Save and immediately tap other controls before re-render (synchronous actingRef lock).
      (saveBtn.props.onPress as () => void)();
      (saveBtn.props.onPress as () => void)();
      (addSectionBtn.props.onPress as () => void)();
      (moveDownFirst.props.onPress as () => void)();
      (moveUpSecond.props.onPress as () => void)();
      (removeSecond.props.onPress as () => void)();
      (nameInput.props.onChangeText as (v: string) => void)('Đổi tên khi đang lưu');
      (cancelBtn.props.onPress as () => void)();

      expect(onUpdate).toHaveBeenCalledTimes(1);

      // Re-render while still submitting: draft remains untouched and still in editor.
      tree = renderTab(props);
      expect(findInputByLabel(tree, t('meetings.admin.templates.name')).props.value).toBe('Mẫu khóa');
      const sectionTitleInputs = findAllByType(tree, stubComponents.TextInput).filter(
        (el) => el.props.placeholder === t('meetings.admin.templates.sectionTitle'),
      );
      expect(sectionTitleInputs).toHaveLength(2);
      expect(sectionTitleInputs[0]?.props.value).toBe('Mục một');
      expect(sectionTitleInputs[1]?.props.value).toBe('Mục hai');

      deferred.resolve(true);
      await deferred.promise;
      await Promise.resolve();
      tree = renderTab(props);
      expect(textContent(tree)).toContain(t('meetings.admin.templates.title'));
    });

    it('re-checks TEMPLATES_ACTIVE_MAX inside handleSave before calling onCreate', async () => {
      const onCreate = vi.fn(async () => true);
      const templates49 = Array.from({ length: TEMPLATES_ACTIVE_MAX - 1 }, (_, i) =>
        makeTemplate(`tpl-${i}`),
      );
      const props49 = makeProps({ query: makeQuery(templates49), onCreate });
      let tree = renderTab(props49);

      // Open create form while at 49/50.
      (findButton(tree, stubComponents.PrimaryButton, t('meetings.admin.templates.add')).props.onPress as () => void)();
      tree = renderTab(props49);
      (findInputByLabel(tree, t('meetings.admin.templates.name')).props.onChangeText as (v: string) => void)(
        'Mẫu thứ 51',
      );
      const titleInput = findInputByLabel(
        tree,
        `${t('meetings.admin.templates.section', { index: '1' })}: ${t('meetings.admin.templates.sectionTitle')}`,
      );
      (titleInput.props.onChangeText as (v: string) => void)('Nội dung');
      tree = renderTab(props49);

      // Background refetch pushes active count to TEMPLATES_ACTIVE_MAX (50).
      const templates50 = [...templates49, makeTemplate('tpl-50')];
      const props50 = makeProps({ query: makeQuery(templates50), onCreate });
      tree = renderTab(props50);

      // Tapping Save must refuse onCreate and surface errorMax alert.
      const saveBtn = findButton(tree, stubComponents.PrimaryButton, t('meetings.admin.settings.save'));
      await (saveBtn.props.onPress as () => Promise<void> | void)();

      expect(onCreate).not.toHaveBeenCalled();
      expect(alertMock.alert).toHaveBeenCalledTimes(1);
      expect(alertMock.alert.mock.calls[0]?.[0]).toBe(t('meetings.admin.templates.error'));
      expect(alertMock.alert.mock.calls[0]?.[1]).toBe(t('meetings.admin.templates.errorMax'));
    });

    it('guards Alert.alert with alertOpenRef until dismissed or unmounted so rapid Save taps never stack', () => {
      const props = makeProps();
      let tree = renderTab(props);

      (findButton(tree, stubComponents.PrimaryButton, t('meetings.admin.templates.add')).props.onPress as () => void)();
      tree = renderTab(props);

      const saveBtn = findButton(tree, stubComponents.PrimaryButton, t('meetings.admin.settings.save'));
      // Trigger three rapid Save taps on empty draft.
      (saveBtn.props.onPress as () => void)();
      (saveBtn.props.onPress as () => void)();
      (saveBtn.props.onPress as () => void)();

      expect(alertMock.alert).toHaveBeenCalledTimes(1);
      expect(alertMock.alert.mock.calls[0]?.[1]).toBe(t('meetings.admin.templates.validationEmpty'));

      // Dismiss via OK/Close button onPress -> next Save can open an alert again.
      const buttons = alertMock.alert.mock.calls[0]?.[2];
      buttons?.[0]?.onPress?.();

      (saveBtn.props.onPress as () => void)();
      expect(alertMock.alert).toHaveBeenCalledTimes(2);

      // Dismiss via options.onDismiss -> next Save can open an alert again.
      const options = alertMock.alert.mock.calls[1]?.[3];
      options?.onDismiss?.();

      (saveBtn.props.onPress as () => void)();
      expect(alertMock.alert).toHaveBeenCalledTimes(3);

      // Unmount resets alertOpenRef without needing dismissal callback.
      resetHooks();
      tree = renderTab(props);
      (findButton(tree, stubComponents.PrimaryButton, t('meetings.admin.templates.add')).props.onPress as () => void)();
      tree = renderTab(props);
      (findButton(tree, stubComponents.PrimaryButton, t('meetings.admin.settings.save')).props.onPress as () => void)();
      expect(alertMock.alert).toHaveBeenCalledTimes(4);

      // Synchronous Alert.alert throw releases alertOpenRef cleanly so subsequent alerts still work.
      alertMock.alert.mock.calls[3]?.[2]?.[0]?.onPress?.();
      alertMock.alert.mockImplementationOnce(() => {
        throw new Error('native alert unavailable');
      });
      const saveBtnAfterRemount = findButton(tree, stubComponents.PrimaryButton, t('meetings.admin.settings.save'));
      (saveBtnAfterRemount.props.onPress as () => void)();
      (saveBtnAfterRemount.props.onPress as () => void)();
      expect(alertMock.alert).toHaveBeenCalledTimes(6);
    });
  });

  describe('3. Functional setDraftSections updaters', () => {
    it('preserves batched rapid title, hint, add, remove, and reorder updates without clobbering', () => {
      const tpl = makeTemplate('tpl-batch', {
        sections: [
          { key: 's1', title: 'Ban đầu 1', hint: 'Gợi ý 1' },
          { key: 's2', title: 'Ban đầu 2', hint: 'Gợi ý 2' },
        ],
      });
      const props = makeProps({ query: makeQuery([tpl]) });
      let tree = renderTab(props);

      (findButton(tree, stubComponents.SecondaryButton, t('meetings.admin.templates.edit')).props.onPress as () => void)();
      tree = renderTab(props);

      const title1 = findInputByLabel(
        tree,
        `${t('meetings.admin.templates.section', { index: '1' })}: ${t('meetings.admin.templates.sectionTitle')}`,
      );
      const hint1 = findInputByLabel(
        tree,
        `${t('meetings.admin.templates.section', { index: '1' })}: ${t('meetings.admin.templates.sectionHint')}`,
      );
      const title2 = findInputByLabel(
        tree,
        `${t('meetings.admin.templates.section', { index: '2' })}: ${t('meetings.admin.templates.sectionTitle')}`,
      );
      const addSectionBtn = findButton(tree, stubComponents.SecondaryButton, t('meetings.admin.templates.addSection'));
      const moveUpSecond = findAllByType(tree, stubComponents.LinkButton).find(
        (b) =>
          b.props.accessibilityLabel ===
          `${t('meetings.admin.templates.section', { index: '2' })}: ${t('meetings.admin.templates.moveUp')}`,
      )!;

      // Batch ALL five updates against the same render snapshot without intermediate re-render.
      (title1.props.onChangeText as (v: string) => void)('Mục 1 mới');
      (hint1.props.onChangeText as (v: string) => void)('Hướng dẫn 1 mới');
      (title2.props.onChangeText as (v: string) => void)('Mục 2 mới');
      (addSectionBtn.props.onPress as () => void)();
      (moveUpSecond.props.onPress as () => void)();

      tree = renderTab(props);

      const titles = findAllByType(tree, stubComponents.TextInput)
        .filter((el) => el.props.placeholder === t('meetings.admin.templates.sectionTitle'))
        .map((el) => el.props.value);
      const hints = findAllByType(tree, stubComponents.TextInput)
        .filter((el) => el.props.placeholder === t('meetings.admin.templates.sectionHint'))
        .map((el) => el.props.value);

      // Section 2 moved to index 0, section 1 moved to index 1 (with both title & hint preserved), and section 3 appended.
      expect(titles).toEqual(['Mục 2 mới', 'Mục 1 mới', '']);
      expect(hints).toEqual(['Gợi ý 2', 'Hướng dẫn 1 mới', '']);
    });

    it('enforces SECTIONS_MAX and SECTIONS_MIN bounds across batched rapid add/remove taps', () => {
      const sevenSections = Array.from({ length: SECTIONS_MAX - 1 }, (_, i) => ({
        key: `k${i}`,
        title: `Mục ${i + 1}`,
        hint: '',
      }));
      const props = makeProps({ query: makeQuery([makeTemplate('tpl-max', { sections: sevenSections })]) });
      let tree = renderTab(props);

      (findButton(tree, stubComponents.SecondaryButton, t('meetings.admin.templates.edit')).props.onPress as () => void)();
      tree = renderTab(props);

      // Two batched rapid add taps at SECTIONS_MAX - 1 must cap cleanly at SECTIONS_MAX.
      const addBtn = findButton(tree, stubComponents.SecondaryButton, t('meetings.admin.templates.addSection'));
      (addBtn.props.onPress as () => void)();
      (addBtn.props.onPress as () => void)();
      tree = renderTab(props);
      expect(
        findAllByType(tree, stubComponents.TextInput).filter(
          (el) => el.props.placeholder === t('meetings.admin.templates.sectionTitle'),
        ),
      ).toHaveLength(SECTIONS_MAX);

      // Test batched rapid remove taps at SECTIONS_MIN + 1 must floor at SECTIONS_MIN.
      resetHooks();
      const twoSections = [
        { key: 'a', title: 'Mục A', hint: '' },
        { key: 'b', title: 'Mục B', hint: '' },
      ];
      const props2 = makeProps({ query: makeQuery([makeTemplate('tpl-min', { sections: twoSections })]) });
      tree = renderTab(props2);
      (findButton(tree, stubComponents.SecondaryButton, t('meetings.admin.templates.edit')).props.onPress as () => void)();
      tree = renderTab(props2);

      const removeFirst = findAllByType(tree, stubComponents.LinkButton).find(
        (b) =>
          b.props.accessibilityLabel ===
          `${t('meetings.admin.templates.section', { index: '1' })}: ${t('meetings.admin.templates.remove')}`,
      )!;
      const removeSecond = findAllByType(tree, stubComponents.LinkButton).find(
        (b) =>
          b.props.accessibilityLabel ===
          `${t('meetings.admin.templates.section', { index: '2' })}: ${t('meetings.admin.templates.remove')}`,
      )!;
      const moveUpSecond = findAllByType(tree, stubComponents.LinkButton).find(
        (b) =>
          b.props.accessibilityLabel ===
          `${t('meetings.admin.templates.section', { index: '2' })}: ${t('meetings.admin.templates.moveUp')}`,
      )!;
      const moveDownFirst = findAllByType(tree, stubComponents.LinkButton).find(
        (b) =>
          b.props.accessibilityLabel ===
          `${t('meetings.admin.templates.section', { index: '1' })}: ${t('meetings.admin.templates.moveDown')}`,
      )!;
      // Batch removals and stale-index reorders: first removes index 0, remaining calls see out-of-bounds / SECTIONS_MIN and no-op safely.
      (removeFirst.props.onPress as () => void)();
      (removeSecond.props.onPress as () => void)();
      (moveUpSecond.props.onPress as () => void)();
      (moveDownFirst.props.onPress as () => void)();
      tree = renderTab(props2);
      const remaining = findAllByType(tree, stubComponents.TextInput).filter(
        (el) => el.props.placeholder === t('meetings.admin.templates.sectionTitle'),
      );
      expect(remaining).toHaveLength(SECTIONS_MIN);
      expect(remaining[0]?.props.value).toBe('Mục B');
    });
  });

  describe('4. Unicode NFC duplicate detection, code-point slicing, and bidi/control sanitization', () => {
    it('detects Vietnamese NFD vs NFC duplicate section titles in both inline warning and handleSave', async () => {
      const onCreate = vi.fn(async () => true);
      const props = makeProps({ onCreate });
      let tree = renderTab(props);

      (findButton(tree, stubComponents.PrimaryButton, t('meetings.admin.templates.add')).props.onPress as () => void)();
      tree = renderTab(props);
      (findButton(tree, stubComponents.SecondaryButton, t('meetings.admin.templates.addSection')).props.onPress as () => void)();
      tree = renderTab(props);

      (findInputByLabel(tree, t('meetings.admin.templates.name')).props.onChangeText as (v: string) => void)(
        'Biên bản họp tuần',
      );
      const title1 = findInputByLabel(
        tree,
        `${t('meetings.admin.templates.section', { index: '1' })}: ${t('meetings.admin.templates.sectionTitle')}`,
      );
      const title2 = findInputByLabel(
        tree,
        `${t('meetings.admin.templates.section', { index: '2' })}: ${t('meetings.admin.templates.sectionTitle')}`,
      );

      const nfcTitle = 'Quyết định'.normalize('NFC');
      const nfdTitle = 'QUYẾT ĐỊNH'.normalize('NFD');
      expect(nfcTitle.toLowerCase()).not.toBe(nfdTitle.toLowerCase());
      expect(normalizeSectionTitleKey(nfcTitle)).toBe(normalizeSectionTitleKey(nfdTitle));

      (title1.props.onChangeText as (v: string) => void)(nfcTitle);
      (title2.props.onChangeText as (v: string) => void)(nfdTitle);
      tree = renderTab(props);

      // Inline duplicate alert renders with accessibilityRole="alert" and accessibilityLiveRegion="polite".
      const alertTexts = findAllByType(tree, stubComponents.Text).filter(
        (el) => textContent(el) === t('meetings.admin.templates.validationDuplicate'),
      );
      expect(alertTexts.length).toBe(2);
      for (const alertText of alertTexts) {
        expect(alertText.props.accessibilityRole).toBe('alert');
        expect(alertText.props.accessibilityLiveRegion).toBe('polite');
      }

      // handleSave also blocks and raises validationDuplicate alert.
      await (findButton(tree, stubComponents.PrimaryButton, t('meetings.admin.settings.save')).props.onPress as () => Promise<void> | void)();
      expect(onCreate).not.toHaveBeenCalled();
      expect(alertMock.alert).toHaveBeenCalledTimes(1);
      expect(alertMock.alert.mock.calls[0]?.[1]).toBe(t('meetings.admin.templates.validationDuplicate'));
    });

    it('reserves copySuffix budget, strips bidi/control chars, and preserves surrogate pairs in handleDuplicate and rendered names', () => {
      const copySuffix = t('meetings.admin.templates.copySuffix');
      const suffixLen = Array.from(copySuffix).length;
      const baseBudget = TEMPLATE_NAME_MAX - suffixLen;

      // Max-length name with bidi/control chars and emoji right at the baseBudget boundary.
      const dirtyEmojiName = `\u202e\u0007${'a'.repeat(baseBudget - 1)}😀${'z'.repeat(10)}\u200b\u2066`;
      const duplicated = buildDuplicateTemplateName(dirtyEmojiName, copySuffix);

      expect(duplicated.endsWith(copySuffix)).toBe(true);
      expect(Array.from(duplicated).length).toBe(TEMPLATE_NAME_MAX);
      expect(LONE_SURROGATE.test(duplicated)).toBe(false);
      expect(duplicated).not.toContain('\u202e');
      expect(duplicated).not.toContain('\u2066');
      expect(duplicated).not.toContain('\u0007');
      expect(duplicated).not.toContain('\u200b');

      // Render in component list: rendered tpl.name strips bidi/control overrides; Duplicate sets draftName cleanly.
      const dirtyTpl = makeTemplate('tpl-bidi', {
        name: '\u202eHọp \u0007bán hàng\u2066\u200b',
      });
      const props = makeProps({ query: makeQuery([dirtyTpl]) });
      let tree = renderTab(props);

      const renderedTexts = findAllByType(tree, stubComponents.Text).map((el) => textContent(el));
      expect(renderedTexts).toContain('Họp bán hàng');
      const forbiddenChars = ['\u202e', '\u2066', '\u0007', '\u200b'];
      expect(renderedTexts.some((txt) => forbiddenChars.some((ch) => txt.includes(ch)))).toBe(false);

      (findButton(tree, stubComponents.SecondaryButton, t('meetings.admin.templates.duplicate')).props.onPress as () => void)();
      tree = renderTab(props);
      expect(findInputByLabel(tree, t('meetings.admin.templates.name')).props.value).toBe(
        `Họp bán hàng${copySuffix}`,
      );
    });

    it('clamps TextInputs by Unicode code points without UTF-16 maxLength splitting surrogate-pair emoji', () => {
      const props = makeProps();
      let tree = renderTab(props);

      (findButton(tree, stubComponents.PrimaryButton, t('meetings.admin.templates.add')).props.onPress as () => void)();
      tree = renderTab(props);

      const nameInput = findInputByLabel(tree, t('meetings.admin.templates.name'));
      const titleInput = findInputByLabel(
        tree,
        `${t('meetings.admin.templates.section', { index: '1' })}: ${t('meetings.admin.templates.sectionTitle')}`,
      );
      const hintInput = findInputByLabel(
        tree,
        `${t('meetings.admin.templates.section', { index: '1' })}: ${t('meetings.admin.templates.sectionHint')}`,
      );

      // Native UTF-16 maxLength must be omitted so surrogate-pair emoji are never split mid-code-point.
      expect(nameInput.props.maxLength).toBeUndefined();
      expect(titleInput.props.maxLength).toBeUndefined();
      expect(hintInput.props.maxLength).toBeUndefined();

      // 79 ASCII + 1 emoji (80 code points, 81 UTF-16 code units) + extra emoji must clamp to exact 80 code points intact.
      const overMaxName = `${'a'.repeat(TEMPLATE_NAME_MAX - 1)}😀🎉`;
      (nameInput.props.onChangeText as (v: string) => void)(overMaxName);

      const overMaxTitle = `${'b'.repeat(SECTION_TITLE_MAX - 1)}🚀✨`;
      (titleInput.props.onChangeText as (v: string) => void)(overMaxTitle);

      const overMaxHint = `${'c'.repeat(SECTION_HINT_MAX - 1)}📌🔥`;
      (hintInput.props.onChangeText as (v: string) => void)(overMaxHint);

      tree = renderTab(props);

      const nextName = findInputByLabel(tree, t('meetings.admin.templates.name')).props.value as string;
      const nextTitle = findInputByLabel(
        tree,
        `${t('meetings.admin.templates.section', { index: '1' })}: ${t('meetings.admin.templates.sectionTitle')}`,
      ).props.value as string;
      const nextHint = findInputByLabel(
        tree,
        `${t('meetings.admin.templates.section', { index: '1' })}: ${t('meetings.admin.templates.sectionHint')}`,
      ).props.value as string;

      expect(nextName).toBe(`${'a'.repeat(TEMPLATE_NAME_MAX - 1)}😀`);
      expect(Array.from(nextName).length).toBe(TEMPLATE_NAME_MAX);
      expect(LONE_SURROGATE.test(nextName)).toBe(false);

      expect(nextTitle).toBe(`${'b'.repeat(SECTION_TITLE_MAX - 1)}🚀`);
      expect(Array.from(nextTitle).length).toBe(SECTION_TITLE_MAX);
      expect(LONE_SURROGATE.test(nextTitle)).toBe(false);

      expect(nextHint).toBe(`${'c'.repeat(SECTION_HINT_MAX - 1)}📌`);
      expect(Array.from(nextHint).length).toBe(SECTION_HINT_MAX);
      expect(LONE_SURROGATE.test(nextHint)).toBe(false);

      expect(sliceByCodePoints('😀🎉', 1)).toBe('😀');
      expect(sliceByCodePoints('😀🎉', 0)).toBe('');
    });
  });

  describe('5. Accessibility and templates error copy', () => {
    it('gives Move Up / Move Down / Remove controls >= 44px height and section-index accessibilityLabels', () => {
      const props = makeProps();
      let tree = renderTab(props);

      (findButton(tree, stubComponents.SecondaryButton, t('meetings.admin.templates.edit')).props.onPress as () => void)();
      tree = renderTab(props);

      const section1 = t('meetings.admin.templates.section', { index: '1' });
      const section2 = t('meetings.admin.templates.section', { index: '2' });
      const expectedLabels = [
        `${section1}: ${t('meetings.admin.templates.moveUp')}`,
        `${section1}: ${t('meetings.admin.templates.moveDown')}`,
        `${section1}: ${t('meetings.admin.templates.remove')}`,
        `${section2}: ${t('meetings.admin.templates.moveUp')}`,
        `${section2}: ${t('meetings.admin.templates.moveDown')}`,
        `${section2}: ${t('meetings.admin.templates.remove')}`,
      ];

      const linkButtons = findAllByType(tree, stubComponents.LinkButton);
      expect(linkButtons.map((b) => b.props.accessibilityLabel)).toEqual(expectedLabels);

      // Every LinkButton wrapper View enforces minWidth >= 48 and minHeight >= 44.
      const wrapperViews = findAllByType(tree, stubComponents.View).filter((view) => {
        const child = view.props.children;
        return isValidElement(child) && child.type === stubComponents.LinkButton;
      });
      expect(wrapperViews).toHaveLength(6);
      for (const wrapper of wrapperViews) {
        const style = flattenStyle(wrapper.props.style);
        expect(Number(style.minWidth)).toBeGreaterThanOrEqual(48);
        expect(Number(style.minHeight)).toBeGreaterThanOrEqual(44);
      }
    });

    it('renders meetings.admin.templates.error instead of meetings.admin.links.error when query.isError is true', () => {
      const props = makeProps({ query: makeQuery(undefined, { isError: true }) });
      const tree = renderTab(props);

      const errorBanners = findAllByType(tree, stubComponents.Banner).filter(
        (b) => b.props.tone === 'danger',
      );
      expect(errorBanners).toHaveLength(1);
      expect(textContent(errorBanners[0])).toBe(t('meetings.admin.templates.error'));

      const src = readFileSync(
        join(MOBILE_ROOT, 'src/screens/meetings/MeetingsOrgTemplatesTab.tsx'),
        'utf8',
      );
      expect(src).not.toContain("t('meetings.admin.links.error')");
      expect(src).toContain("t('meetings.admin.templates.error')");
      expect(src).not.toContain('\u2014');
      expect(src).not.toContain(['@ludy', 'kernel-contract'].join('/'));
    });
  });
});
