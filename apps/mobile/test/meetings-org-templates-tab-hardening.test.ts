// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for the Mobile MeetingsOrgTemplatesTab hardening of #11722:
// 1. A late save or archive completion after an org switch or read-only flip never touches the next action.
// 2. A failed template load offers a guarded Retry and hides stale cards.
// 3. Feedback, search and duplicate names stay bounded and free of invisible characters.
// 4. Loading, alerts, the filter group and the progress bar are announced correctly.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import type { MinutesTemplateView } from '../src/screens/meetings/model.ts';
import {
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
  sliceByCodePoints,
} = await import('../src/screens/meetings/MeetingsOrgTemplatesTab.tsx');

type TabProps = Parameters<typeof MeetingsOrgTemplatesTab>[0];
type AnyElement = ReactElement<Record<string, unknown>>;

const t = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');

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
  overrides: Record<string, unknown> = {},
): TabProps['query'] {
  return {
    data: templates === undefined ? undefined : { templates },
    isLoading: false,
    isError: false,
    isFetching: false,
    ...overrides,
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

type Press = () => void;
type ChangeText = (value: string) => void;

const RETRY = t('meetings.prep.retry');
const EDIT = t('meetings.admin.templates.edit');
const ARCHIVE = t('meetings.admin.templates.archive');
const DUPLICATE = t('meetings.admin.templates.duplicate');
const SAVE = t('meetings.admin.settings.save');
const NAME = t('meetings.admin.templates.name');
const SEARCH = t('meetings.admin.templates.search');

function press(tree: ReactNode, type: unknown, label: string) {
  (findButton(tree, type, label).props.onPress as Press)();
}

function hasButton(tree: ReactNode, type: unknown, label: string): boolean {
  return findAllByType(tree, type).some((el) => el.props.label === label);
}

async function settle() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

function alertRegions(tree: ReactNode): AnyElement[] {
  return findAllByType(tree, stubComponents.View).filter(
    (el) => el.props.accessibilityRole === 'alert',
  );
}

describe('MeetingsOrgTemplatesTab hardening (#11722)', () => {
  beforeEach(() => {
    resetHooks();
    alertMock.alert.mockReset();
  });

  afterEach(() => {
    resetHooks();
  });

  describe('1. Action-token fencing and reset cleanup', () => {
    it('ignores a save that completes after query.data cleared, without unlocking the next save', async () => {
      const first = createDeferred<boolean>();
      const second = createDeferred<boolean>();
      const onUpdateA = vi.fn(() => first.promise);
      const onUpdateB = vi.fn(() => second.promise);
      const propsA = makeProps({ query: makeQuery([makeTemplate('tpl-a')]), onUpdate: onUpdateA });
      const propsB = makeProps({
        query: makeQuery([makeTemplate('tpl-b', { name: 'Mẫu công ty B' })]),
        onUpdate: onUpdateB,
      });

      let tree = renderTab(propsA);
      press(tree, stubComponents.SecondaryButton, EDIT);
      tree = renderTab(propsA);
      press(tree, stubComponents.PrimaryButton, SAVE);
      tree = renderTab(propsA);
      expect(findButton(tree, stubComponents.PrimaryButton, SAVE).props.busy).toBe(true);

      renderTab(makeProps({ query: makeQuery(undefined) }));
      tree = renderTab(propsB);
      expect(findButton(tree, stubComponents.SecondaryButton, EDIT).props.disabled).toBe(false);

      press(tree, stubComponents.SecondaryButton, EDIT);
      tree = renderTab(propsB);
      press(tree, stubComponents.PrimaryButton, SAVE);
      expect(onUpdateB).toHaveBeenCalledTimes(1);

      first.resolve(true);
      await settle();
      tree = renderTab(propsB);
      expect(findInputByLabel(tree, NAME).props.value).toBe('Mẫu công ty B');
      expect(findButton(tree, stubComponents.PrimaryButton, SAVE).props.busy).toBe(true);
      press(tree, stubComponents.PrimaryButton, SAVE);
      expect(onUpdateB).toHaveBeenCalledTimes(1);

      second.resolve(true);
      await settle();
      tree = renderTab(propsB);
      expect(textContent(tree)).toContain(t('meetings.admin.templates.title'));
    });

    it('releases an archive in flight when isReadOnly activates and ignores its late completion', async () => {
      const first = createDeferred<boolean>();
      const second = createDeferred<boolean>();
      const onArchive = vi
        .fn<(id: string) => Promise<boolean>>()
        .mockImplementationOnce(() => first.promise)
        .mockImplementationOnce(() => second.promise);
      const props = makeProps({ query: makeQuery([makeTemplate('tpl-1')]), onArchive });

      let tree = renderTab(props);
      press(tree, stubComponents.SecondaryButton, ARCHIVE);
      tree = renderTab(props);
      press(tree, stubComponents.DangerButton, ARCHIVE);
      tree = renderTab(props);
      expect(findButton(tree, stubComponents.DangerButton, ARCHIVE).props.busy).toBe(true);

      tree = renderTab({ ...props, isReadOnly: true });
      expect(hasButton(tree, stubComponents.DangerButton, ARCHIVE)).toBe(false);

      tree = renderTab(props);
      expect(findButton(tree, stubComponents.SecondaryButton, ARCHIVE).props.disabled).toBe(false);
      press(tree, stubComponents.SecondaryButton, ARCHIVE);
      tree = renderTab(props);
      press(tree, stubComponents.DangerButton, ARCHIVE);
      expect(onArchive).toHaveBeenCalledTimes(2);

      first.resolve(true);
      await settle();
      tree = renderTab(props);
      expect(findButton(tree, stubComponents.DangerButton, ARCHIVE).props.busy).toBe(true);

      second.resolve(true);
      await settle();
      tree = renderTab(props);
      expect(hasButton(tree, stubComponents.DangerButton, ARCHIVE)).toBe(false);
    });

    it('unlocks after a failed save and keeps the draft', async () => {
      const onUpdate = vi.fn(async () => {
        throw new Error('network');
      });
      const props = makeProps({ query: makeQuery([makeTemplate('tpl-1')]), onUpdate });
      let tree = renderTab(props);
      press(tree, stubComponents.SecondaryButton, EDIT);
      tree = renderTab(props);
      press(tree, stubComponents.PrimaryButton, SAVE);
      await settle();
      tree = renderTab(props);
      expect(findInputByLabel(tree, NAME).props.value).toBe('Mẫu tpl-1');
      expect(findButton(tree, stubComponents.PrimaryButton, SAVE).props.disabled).toBe(false);
    });

    it('keeps the editor open when a refetch returns the same id in another letter case', () => {
      const props = makeProps({ query: makeQuery([makeTemplate('AbC-1', { name: 'Họp tuần' })]) });
      let tree = renderTab(props);
      press(tree, stubComponents.SecondaryButton, EDIT);
      renderTab(props);
      tree = renderTab({
        ...props,
        query: makeQuery([makeTemplate(' abc-1 ', { name: 'Họp tuần' })]),
      });
      expect(findInputByLabel(tree, NAME).props.value).toBe('Họp tuần');
    });

    it('opens and duplicates a template whose sections are not an array', () => {
      const broken = makeTemplate('tpl-1', {
        sections: null as unknown as MinutesTemplateView['sections'],
      });
      const props = makeProps({ query: makeQuery([broken]) });
      let tree = renderTab(props);
      expect(textContent(tree)).toContain(
        t('meetings.admin.templates.sectionCount', { count: '0' }),
      );
      press(tree, stubComponents.SecondaryButton, EDIT);
      tree = renderTab(props);
      expect(findInputByLabel(tree, NAME).props.value).toBe('Mẫu tpl-1');

      press(tree, stubComponents.SecondaryButton, t('meetings.admin.cancel'));
      tree = renderTab(props);
      press(tree, stubComponents.SecondaryButton, DUPLICATE);
      tree = renderTab(props);
      expect(
        findAllByType(tree, stubComponents.TextInput).filter(
          (el) => el.props.placeholder === t('meetings.admin.templates.sectionTitle'),
        ),
      ).toHaveLength(1);
    });
  });

  describe('2. Guarded Retry on a failed load', () => {
    it('refetches once per tap burst, shows busy, and unlocks after success or failure', async () => {
      const first = createDeferred<unknown>();
      const refetch = vi
        .fn<() => Promise<unknown>>()
        .mockImplementationOnce(() => first.promise)
        .mockImplementationOnce(async () => {
          throw new Error('offline');
        })
        .mockImplementation(async () => undefined);
      const props = makeProps({ query: makeQuery(undefined, { isError: true, refetch }) });
      let tree = renderTab(props);
      press(tree, stubComponents.SecondaryButton, RETRY);
      press(tree, stubComponents.SecondaryButton, RETRY);
      expect(refetch).toHaveBeenCalledTimes(1);
      tree = renderTab(props);
      expect(findButton(tree, stubComponents.SecondaryButton, RETRY).props.busy).toBe(true);
      expect(findButton(tree, stubComponents.SecondaryButton, RETRY).props.disabled).toBe(true);

      first.resolve(undefined);
      await settle();
      tree = renderTab(props);
      expect(findButton(tree, stubComponents.SecondaryButton, RETRY).props.disabled).toBe(false);

      press(tree, stubComponents.SecondaryButton, RETRY);
      await settle();
      tree = renderTab(props);
      press(tree, stubComponents.SecondaryButton, RETRY);
      expect(refetch).toHaveBeenCalledTimes(3);
      await settle();
    });

    it('does nothing while fetching, while read-only, or without a refetch function', () => {
      const refetch = vi.fn(async () => undefined);
      for (const props of [
        makeProps({ query: makeQuery(undefined, { isError: true, isFetching: true, refetch }) }),
        makeProps({ query: makeQuery(undefined, { isError: true, refetch }), isReadOnly: true }),
      ]) {
        resetHooks();
        const tree = renderTab(props);
        expect(findButton(tree, stubComponents.SecondaryButton, RETRY).props.disabled).toBe(true);
        press(tree, stubComponents.SecondaryButton, RETRY);
      }
      expect(refetch).not.toHaveBeenCalled();

      resetHooks();
      const props = makeProps({ query: makeQuery(undefined, { isError: true }) });
      press(renderTab(props), stubComponents.SecondaryButton, RETRY);
      expect(findButton(renderTab(props), stubComponents.SecondaryButton, RETRY).props.busy).toBe(false);
    });

    it('hides stale cards on error and keeps Retry outside the danger banner', () => {
      const templates = [makeTemplate('tpl-1', { name: 'Mẫu cũ còn lưu' })];
      let tree = renderTab(makeProps({ query: makeQuery(templates, { isError: true }) }));
      expect(textContent(tree)).not.toContain('Mẫu cũ còn lưu');
      expect(hasButton(tree, stubComponents.SecondaryButton, EDIT)).toBe(false);

      const regions = alertRegions(tree);
      expect(regions).toHaveLength(1);
      expect(regions[0]?.props.accessibilityLiveRegion).toBe('assertive');
      expect(findAllByType(regions[0], stubComponents.Banner)).toHaveLength(1);
      expect(findAllByType(regions[0], stubComponents.SecondaryButton)).toHaveLength(0);
      expect(hasButton(tree, stubComponents.SecondaryButton, RETRY)).toBe(true);

      tree = renderTab(makeProps({ query: makeQuery(templates) }));
      expect(textContent(tree)).toContain('Mẫu cũ còn lưu');
      expect(hasButton(tree, stubComponents.SecondaryButton, RETRY)).toBe(false);
    });
  });

  it('keeps loaded templates viewable when going offline interrupts a refetch', () => {
    const query = makeQuery([makeTemplate('tpl-arch', { archived: true })], {
      isError: true,
      error: new Error('stale-session'),
    });
    const tree = renderTab(makeProps({ query, isReadOnly: true }));
    const view = findButton(tree, stubComponents.SecondaryButton, t('meetings.admin.templates.view'));
    expect(view.props.disabled).toBe(false);
    expect(hasButton(tree, stubComponents.SecondaryButton, RETRY)).toBe(false);

    const empty = makeQuery(undefined, { isError: true, error: new Error('stale-session') });
    expect(
      hasButton(renderTab(makeProps({ query: empty })), stubComponents.SecondaryButton, RETRY),
    ).toBe(true);
  });

  describe('3. Text hygiene and bounds', () => {
    it('drops lone surrogates and refuses non-finite or non-positive limits in sliceByCodePoints', () => {
      expect(sliceByCodePoints('a\ud83db\ude00c', 10)).toBe('abc');
      expect(sliceByCodePoints('\ud83dab', 2)).toBe('ab');
      expect(sliceByCodePoints('😀🎉', 1.9)).toBe('😀');
      for (const limit of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1, 0.5]) {
        expect(sliceByCodePoints('abc', limit)).toBe('');
      }
      expect(sliceByCodePoints(null as unknown as string, 5)).toBe('');
    });

    it('keeps duplicate names bounded for malformed names and suffixes', () => {
      expect(buildDuplicateTemplateName('Họp', ' (\ud83dBản sao)')).toBe('Họp (Bản sao)');
      expect(buildDuplicateTemplateName('Họp', undefined as unknown as string)).toBe('Họp');
      expect(buildDuplicateTemplateName(null as unknown as string, ' (Bản sao)')).toBe('(Bản sao)');
      const long = buildDuplicateTemplateName('Họp', 'x'.repeat(TEMPLATE_NAME_MAX * 3));
      expect(Array.from(long)).toHaveLength(TEMPLATE_NAME_MAX);
    });

    it('caps the search text by code points', () => {
      const props = makeProps();
      let tree = renderTab(props);
      (findInputByLabel(tree, SEARCH).props.onChangeText as ChangeText)(
        '😀'.repeat(TEMPLATE_NAME_MAX * 2 + 5),
      );
      tree = renderTab(props);
      expect(findInputByLabel(tree, SEARCH).props.value).toBe('😀'.repeat(TEMPLATE_NAME_MAX * 2));
    });

    it('scrubs feedback in the list and the editor, and skips feedback with nothing visible', () => {
      const props = makeProps({ feedback: { tone: 'danger', text: '\u202eKhông\u200b lưu\n được\ud83d' } });
      let tree = renderTab(props);
      expect(textContent(alertRegions(tree)[0])).toBe('Không lưu được');
      expect(alertRegions(tree)[0]?.props.accessibilityLiveRegion).toBe('assertive');
      press(tree, stubComponents.PrimaryButton, t('meetings.admin.templates.add'));
      tree = renderTab(props);
      expect(textContent(alertRegions(tree)[0])).toBe('Không lưu được');

      resetHooks();
      tree = renderTab(makeProps({ feedback: { tone: 'info', text: 'Đã lưu' } }));
      expect(alertRegions(tree)[0]?.props.accessibilityLiveRegion).toBe('polite');

      resetHooks();
      tree = renderTab(makeProps({ feedback: { tone: 'info', text: '\u200b\u2066' } }));
      expect(alertRegions(tree)).toHaveLength(0);
    });

    it('uses no regex syntax Hermes rejects and no long dashes', () => {
      const src = readFileSync(
        join(MOBILE_ROOT, 'src/screens/meetings/MeetingsOrgTemplatesTab.tsx'),
        'utf8',
      );
      for (const forbidden of ['\\p{', '\\P{', '(?<=', '(?<!', '\u2013', '\u2014']) {
        expect(src).not.toContain(forbidden);
      }
    });
  });

  describe('4. Accessibility', () => {
    it('labels the loading indicator and groups the filters as a radiogroup', () => {
      const tree = renderTab(makeProps({ query: makeQuery(undefined, { isLoading: true }) }));
      expect(
        findAllByType(tree, stubComponents.ActivityIndicator)[0]?.props.accessibilityLabel,
      ).toBe(t('meetings.detail.audio.loading'));
      const group = findAllByType(tree, stubComponents.View).find(
        (el) => el.props.accessibilityRole === 'radiogroup',
      );
      expect(group).toBeDefined();
      expect(findAllByType(group, stubComponents.ChoiceChip)).toHaveLength(3);
    });

    it('clamps the progressbar value to the active template limit', () => {
      const over = Array.from({ length: TEMPLATES_ACTIVE_MAX + 3 }, (_, i) => makeTemplate(`tpl-${i}`));
      const tree = renderTab(makeProps({ query: makeQuery(over) }));
      const bar = findAllByType(tree, stubComponents.View).find(
        (el) => el.props.accessibilityRole === 'progressbar',
      );
      expect(bar?.props.accessibilityValue).toEqual({
        min: 0,
        max: TEMPLATES_ACTIVE_MAX,
        now: TEMPLATES_ACTIVE_MAX,
      });
    });

    it('announces the archive confirmation and keeps its buttons outside the alert', () => {
      const props = makeProps({ query: makeQuery([makeTemplate('tpl-1')]) });
      let tree = renderTab(props);
      press(tree, stubComponents.SecondaryButton, ARCHIVE);
      tree = renderTab(props);
      const region = alertRegions(tree)[0];
      expect(region?.props.accessibilityLiveRegion).toBe('assertive');
      expect(textContent(region)).toContain(t('meetings.admin.templates.archiveConfirmTitle'));
      expect(findAllByType(region, stubComponents.DangerButton)).toHaveLength(0);
    });
  });
});
