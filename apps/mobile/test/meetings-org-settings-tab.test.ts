// SPDX-License-Identifier: AGPL-3.0-only
// Unit and behavioral regression tests for Mobile MeetingsOrgSettingsTab (#10615):
// 1. Read-only / query-clear teardown and monotonic syncEpochRef save-epoch guard.
// 2. Strict finite non-negative integer validation and fail-closed retention invariant banner + Save disable.
// 3. Partial-payload resilience and guarded Retry recovery on query.isError.
// 4. Accessibility for ActivityIndicator, 5 radiogroup containers, and busy Save label.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import type {
  MeetingConsentPolicyState,
  MeetingMinutesEsignState,
  MeetingSettings,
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
  states: [] as unknown[],
  stateCursor: 0,
  refs: [] as Array<{ current: unknown }>,
  refCursor: 0,
  effects: [] as Array<EffectRecord | undefined>,
  effectCursor: 0,
  pendingEffects: [] as PendingEffect[],
  dirty: false,
}));

const stubComponents = vi.hoisted(() => {
  const ActivityIndicator = (_props: Record<string, unknown>): ReactNode => null;
  const Text = (_props: Record<string, unknown>): ReactNode => null;
  const View = (_props: Record<string, unknown>): ReactNode => null;
  const Banner = (_props: Record<string, unknown>): ReactNode => null;
  const Body = (_props: Record<string, unknown>): ReactNode => null;
  const ChoiceChip = (_props: Record<string, unknown>): ReactNode => null;
  const PrimaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const SecondaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const SectionHeading = (_props: Record<string, unknown>): ReactNode => null;
  return {
    ActivityIndicator,
    Text,
    View,
    Banner,
    Body,
    ChoiceChip,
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
  Text: stubComponents.Text,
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

const { MeetingsOrgSettingsTab, parseRetentionDays } = await import(
  '../src/screens/meetings/MeetingsOrgSettingsTab.tsx'
);

type TabProps = Parameters<typeof MeetingsOrgSettingsTab>[0];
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
    hookDriver.effectCursor = 0;
    hookDriver.dirty = false;
    tree = MeetingsOrgSettingsTab(props);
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

function findChip(tree: ReactNode, accessibilityLabel: string): AnyElement {
  const found = findAllByType(tree, stubComponents.ChoiceChip).find(
    (el) => el.props.accessibilityLabel === accessibilityLabel,
  );
  if (!found) {
    throw new Error(`Expected ChoiceChip with accessibilityLabel "${accessibilityLabel}"`);
  }
  return found;
}

function findPrimaryButton(tree: ReactNode): AnyElement {
  const found = findAllByType(tree, stubComponents.PrimaryButton)[0];
  if (!found) {
    throw new Error('Expected PrimaryButton in tree');
  }
  return found;
}

function findSecondaryButton(tree: ReactNode, label: string): AnyElement {
  const found = findAllByType(tree, stubComponents.SecondaryButton).find(
    (el) => el.props.label === label,
  );
  if (!found) {
    throw new Error(`Expected SecondaryButton with label "${label}"`);
  }
  return found;
}

interface MockSettingsPayload {
  settings?: Partial<Record<keyof MeetingSettings, unknown>> | null;
  consentPolicy?: Partial<Record<keyof MeetingConsentPolicyState, unknown>> | null;
  minutesEsign?: Partial<Record<keyof MeetingMinutesEsignState, unknown>> | null;
}

function makeFullData(
  overrides: {
    settings?: Partial<MeetingSettings>;
    consentPolicy?: Partial<MeetingConsentPolicyState>;
    minutesEsign?: Partial<MeetingMinutesEsignState>;
  } = {},
): {
  settings: MeetingSettings;
  consentPolicy: MeetingConsentPolicyState;
  minutesEsign: MeetingMinutesEsignState;
} {
  return {
    settings: {
      audioRetentionDays: 30,
      videoRetentionDays: 7,
      textRetentionDays: 90,
      ...overrides.settings,
    },
    consentPolicy: {
      policy: 'standard',
      ...overrides.consentPolicy,
    },
    minutesEsign: {
      enabled: false,
      ...overrides.minutesEsign,
    },
  };
}

function makeQuery(
  data: MockSettingsPayload | undefined,
  overrides: {
    isLoading?: boolean;
    isError?: boolean;
    isFetching?: boolean;
    dataUpdatedAt?: number;
    refetch?: () => Promise<unknown>;
  } = {},
): TabProps['query'] {
  return {
    data,
    isLoading: overrides.isLoading ?? false,
    isError: overrides.isError ?? false,
    isFetching: overrides.isFetching ?? false,
    dataUpdatedAt: overrides.dataUpdatedAt ?? 1000,
    refetch: overrides.refetch ?? vi.fn(async () => ({})),
  } as unknown as TabProps['query'];
}

function makeProps(overrides: Partial<TabProps> = {}): TabProps {
  return {
    query: makeQuery(makeFullData()),
    isReadOnly: false,
    feedback: null,
    onSaveSettings: vi.fn(async () => true),
    onSaveConsent: vi.fn(async () => true),
    onSaveEsign: vi.fn(async () => true),
    ...overrides,
  };
}

describe('MeetingsOrgSettingsTab hardening (#10615)', () => {
  beforeEach(() => {
    resetHooks();
  });

  afterEach(() => {
    resetHooks();
  });

  describe('1. Read-only / query-clear teardown and monotonic save-epoch guard', () => {
    it('discards unsaved local edits and resyncs to serverSettings when isReadOnly flips to true', () => {
      const props = makeProps({ query: makeQuery(makeFullData()) });
      let tree = renderTab(props);

      // Edit audio from 30 -> 90 and text from 90 -> 365.
      const audio90 = findChip(tree, `${t('meetings.admin.settings.audioRetention')}: 90`);
      (audio90.props.onPress as () => void)();
      tree = renderTab(props);
      const text365 = findChip(tree, `${t('meetings.admin.settings.textRetention')}: 365`);
      (text365.props.onPress as () => void)();
      tree = renderTab(props);

      expect(findChip(tree, `${t('meetings.admin.settings.audioRetention')}: 90`).props.selected).toBe(true);
      expect(findChip(tree, `${t('meetings.admin.settings.textRetention')}: 365`).props.selected).toBe(true);
      expect(findPrimaryButton(tree).props.disabled).toBe(false);

      // Flip isReadOnly to true -> discards draft and resyncs to server (30 / 7 / 90).
      tree = renderTab({ ...props, isReadOnly: true });
      expect(findChip(tree, `${t('meetings.admin.settings.audioRetention')}: 30`).props.selected).toBe(true);
      expect(findChip(tree, `${t('meetings.admin.settings.audioRetention')}: 90`).props.selected).toBe(false);
      expect(findChip(tree, `${t('meetings.admin.settings.textRetention')}: 90`).props.selected).toBe(true);
      expect(findPrimaryButton(tree).props.disabled).toBe(true);

      // Flip isReadOnly back to false -> stale draft must not return; Save stays disabled.
      tree = renderTab({ ...props, isReadOnly: false });
      expect(findChip(tree, `${t('meetings.admin.settings.audioRetention')}: 30`).props.selected).toBe(true);
      expect(findChip(tree, `${t('meetings.admin.settings.textRetention')}: 90`).props.selected).toBe(true);
      expect(findPrimaryButton(tree).props.disabled).toBe(true);
    });

    it('clears local draft state when query.data clears and never leaks Org A edits into Org B', () => {
      const orgAProps = makeProps({
        query: makeQuery(
          makeFullData({
            settings: { audioRetentionDays: 30, videoRetentionDays: 7, textRetentionDays: 90 },
          }),
          { dataUpdatedAt: 1000 },
        ),
      });
      let tree = renderTab(orgAProps);

      // Edit Org A draft to audio 90.
      (findChip(tree, `${t('meetings.admin.settings.audioRetention')}: 90`).props.onPress as () => void)();
      tree = renderTab(orgAProps);
      expect(findChip(tree, `${t('meetings.admin.settings.audioRetention')}: 90`).props.selected).toBe(true);

      // Clear query.data (org switch / logout).
      tree = renderTab(makeProps({ query: makeQuery(undefined, { dataUpdatedAt: 0 }) }));
      expect(findAllByType(tree, stubComponents.ChoiceChip)).toHaveLength(0);

      // Load Org B with distinct settings (7 / 7 / 365).
      const orgBProps = makeProps({
        query: makeQuery(
          makeFullData({
            settings: { audioRetentionDays: 7, videoRetentionDays: 7, textRetentionDays: 365 },
          }),
          { dataUpdatedAt: 2000 },
        ),
      });
      tree = renderTab(orgBProps);
      expect(findChip(tree, `${t('meetings.admin.settings.audioRetention')}: 7`).props.selected).toBe(true);
      expect(findChip(tree, `${t('meetings.admin.settings.textRetention')}: 365`).props.selected).toBe(true);
      expect(findPrimaryButton(tree).props.disabled).toBe(true);
    });

    it('ignores late-resolving save completion after query.data clear so Org B state is never overwritten', async () => {
      const orgASave = createDeferred<boolean>();
      const onSaveSettings = vi.fn(() => orgASave.promise);
      const orgAProps = makeProps({
        query: makeQuery(
          makeFullData({
            settings: { audioRetentionDays: 30, videoRetentionDays: 7, textRetentionDays: 90 },
          }),
          { dataUpdatedAt: 1000 },
        ),
        onSaveSettings,
      });
      let tree = renderTab(orgAProps);

      // Edit Org A audio to 90 and trigger save (in flight at epoch 0).
      (findChip(tree, `${t('meetings.admin.settings.audioRetention')}: 90`).props.onPress as () => void)();
      tree = renderTab(orgAProps);
      (findPrimaryButton(tree).props.onPress as () => void)();
      tree = renderTab(orgAProps);
      expect(onSaveSettings).toHaveBeenCalledTimes(1);

      // Org switch clears query.data (increments syncEpochRef and resets saving lock), then Org B loads.
      tree = renderTab(makeProps({ query: makeQuery(undefined, { dataUpdatedAt: 0 }), onSaveSettings }));
      const orgBProps = makeProps({
        query: makeQuery(
          makeFullData({
            settings: { audioRetentionDays: 7, videoRetentionDays: 7, textRetentionDays: 90 },
          }),
          { dataUpdatedAt: 2000 },
        ),
        onSaveSettings,
      });
      tree = renderTab(orgBProps);

      // Admin edits Org B text retention to 730 while Org A save is still pending.
      (findChip(tree, `${t('meetings.admin.settings.textRetention')}: 730`).props.onPress as () => void)();
      tree = renderTab(orgBProps);
      expect(findChip(tree, `${t('meetings.admin.settings.textRetention')}: 730`).props.selected).toBe(true);
      expect(findPrimaryButton(tree).props.disabled).toBe(false);

      // Org A's stale save resolves true late -> must NOT clear Org B's hasLocalEdits or corrupt baseline.
      orgASave.resolve(true);
      await orgASave.promise;
      await Promise.resolve();
      tree = renderTab(orgBProps);

      expect(findChip(tree, `${t('meetings.admin.settings.audioRetention')}: 7`).props.selected).toBe(true);
      expect(findChip(tree, `${t('meetings.admin.settings.textRetention')}: 730`).props.selected).toBe(true);
      expect(findPrimaryButton(tree).props.disabled).toBe(false);
    });

    it('ignores late-resolving save completion after isReadOnly flip and does not unlock a subsequent save', async () => {
      const firstSave = createDeferred<boolean>();
      const secondSave = createDeferred<boolean>();
      const onSaveSettings = vi
        .fn<TabProps['onSaveSettings']>()
        .mockImplementationOnce(() => firstSave.promise)
        .mockImplementationOnce(() => secondSave.promise);

      const baseProps = makeProps({ onSaveSettings });
      let tree = renderTab(baseProps);

      // Edit audio to 90 and trigger firstSave.
      (findChip(tree, `${t('meetings.admin.settings.audioRetention')}: 90`).props.onPress as () => void)();
      tree = renderTab(baseProps);
      (findPrimaryButton(tree).props.onPress as () => void)();
      tree = renderTab(baseProps);
      expect(onSaveSettings).toHaveBeenCalledTimes(1);

      // Flip isReadOnly true (advances syncEpochRef, resets draft & saving state), then back to false.
      tree = renderTab({ ...baseProps, isReadOnly: true });
      tree = renderTab({ ...baseProps, isReadOnly: false });

      // Start a new edit (text 365) and trigger secondSave while firstSave is still pending.
      (findChip(tree, `${t('meetings.admin.settings.textRetention')}: 365`).props.onPress as () => void)();
      tree = renderTab({ ...baseProps, isReadOnly: false });
      (findPrimaryButton(tree).props.onPress as () => void)();
      tree = renderTab({ ...baseProps, isReadOnly: false });
      expect(onSaveSettings).toHaveBeenCalledTimes(2);
      expect(findPrimaryButton(tree).props.busy).toBe(true);

      // Late resolution of firstSave must neither clear hasLocalEdits nor clear secondSave's busy state.
      firstSave.resolve(true);
      await firstSave.promise;
      await Promise.resolve();
      tree = renderTab({ ...baseProps, isReadOnly: false });

      expect(findPrimaryButton(tree).props.busy).toBe(true);
      expect(findChip(tree, `${t('meetings.admin.settings.textRetention')}: 365`).props.selected).toBe(true);

      // Now finish secondSave cleanly.
      secondSave.resolve(true);
      await secondSave.promise;
      await Promise.resolve();
      tree = renderTab({ ...baseProps, isReadOnly: false });
      expect(findPrimaryButton(tree).props.busy).toBe(false);
      expect(findPrimaryButton(tree).props.disabled).toBe(true);
    });

    it('preserves active local edits across background refetches while isReadOnly remains false', () => {
      const props1 = makeProps({
        query: makeQuery(
          makeFullData({
            settings: { audioRetentionDays: 30, videoRetentionDays: 7, textRetentionDays: 90 },
          }),
          { dataUpdatedAt: 1000 },
        ),
      });
      let tree = renderTab(props1);

      (findChip(tree, `${t('meetings.admin.settings.audioRetention')}: 90`).props.onPress as () => void)();
      tree = renderTab(props1);
      expect(findChip(tree, `${t('meetings.admin.settings.audioRetention')}: 90`).props.selected).toBe(true);

      // Background refetch arrives with updated textRetentionDays while admin is still editing.
      const props2 = makeProps({
        query: makeQuery(
          makeFullData({
            settings: { audioRetentionDays: 30, videoRetentionDays: 7, textRetentionDays: 365 },
          }),
          { dataUpdatedAt: 2000 },
        ),
      });
      tree = renderTab(props2);
      expect(findChip(tree, `${t('meetings.admin.settings.audioRetention')}: 90`).props.selected).toBe(true);
      expect(findPrimaryButton(tree).props.disabled).toBe(false);
    });
  });

  describe('2. Strict finite non-negative integer validation and fail-closed retention invariant', () => {
    it('parseRetentionDays accepts only finite non-negative integers and normalizes -0 to 0', () => {
      expect(parseRetentionDays(0)).toBe(0);
      expect(Object.is(parseRetentionDays(-0), 0)).toBe(true);
      expect(parseRetentionDays(7)).toBe(7);
      expect(parseRetentionDays(730)).toBe(730);

      expect(parseRetentionDays(Number.NaN)).toBeNull();
      expect(parseRetentionDays(Number.POSITIVE_INFINITY)).toBeNull();
      expect(parseRetentionDays(Number.NEGATIVE_INFINITY)).toBeNull();
      expect(parseRetentionDays(-1)).toBeNull();
      expect(parseRetentionDays(7.5)).toBeNull();
      expect(parseRetentionDays('30')).toBeNull();
      expect(parseRetentionDays(null)).toBeNull();
      expect(parseRetentionDays(undefined)).toBeNull();
    });

    it('fails closed on non-finite, negative, fractional, or non-numeric server retention values', () => {
      const malformedCases: Array<Record<string, unknown>> = [
        { audioRetentionDays: Number.NaN, videoRetentionDays: 7, textRetentionDays: 90 },
        { audioRetentionDays: Number.POSITIVE_INFINITY, videoRetentionDays: 7, textRetentionDays: 90 },
        { audioRetentionDays: 30, videoRetentionDays: -1, textRetentionDays: 90 },
        { audioRetentionDays: 30, videoRetentionDays: 7.5, textRetentionDays: 90 },
        { audioRetentionDays: 30, videoRetentionDays: 7, textRetentionDays: '90' },
      ];

      for (const badSettings of malformedCases) {
        resetHooks();
        const tree = renderTab(
          makeProps({
            query: makeQuery({
              settings: badSettings,
              consentPolicy: { policy: 'standard' },
              minutesEsign: { enabled: true },
            }),
          }),
        );

        // Retention section and Save button must not render (never unlocks video=30 on NaN/Infinity).
        expect(findAllByType(tree, stubComponents.PrimaryButton)).toHaveLength(0);
        expect(textContent(tree)).not.toContain(t('meetings.admin.settings.videoRetention'));

        // Valid sibling sections (consent policy + minutes e-sign) still render cleanly.
        expect(textContent(tree)).toContain(t('meetings.admin.settings.consentPolicy'));
        expect(textContent(tree)).toContain(t('meetings.admin.settings.minutesEsign'));
      }
    });

    it('disables Save and renders danger Banner with errorInvalid on invalid audio/video combination until repaired', () => {
      const onSaveSettings = vi.fn(async () => true);
      const props = makeProps({
        query: makeQuery(
          makeFullData({
            // Invalid combination: video (30) > max(audio (7), 7).
            settings: { audioRetentionDays: 7, videoRetentionDays: 30, textRetentionDays: 90 },
          }),
        ),
        onSaveSettings,
      });
      let tree = renderTab(props);

      // Danger banner shows errorInvalid and Save is disabled.
      const dangerBanners = findAllByType(tree, stubComponents.Banner).filter(
        (b) => b.props.tone === 'danger',
      );
      expect(dangerBanners).toHaveLength(1);
      expect(textContent(dangerBanners[0])).toBe(t('meetings.admin.settings.errorInvalid'));
      expect(findPrimaryButton(tree).props.disabled).toBe(true);

      // Even after editing text retention to 365 (making hasLocalEdits=true), Save MUST remain disabled.
      (findChip(tree, `${t('meetings.admin.settings.textRetention')}: 365`).props.onPress as () => void)();
      tree = renderTab(props);
      expect(findPrimaryButton(tree).props.disabled).toBe(true);
      expect(textContent(tree)).toContain(t('meetings.admin.settings.errorInvalid'));

      // Direct invocation of Save handler still refuses to call onSaveSettings.
      (findPrimaryButton(tree).props.onPress as () => void)();
      expect(onSaveSettings).not.toHaveBeenCalled();

      // Repair by lowering video to 7 -> danger banner clears and Save enables.
      (findChip(tree, `${t('meetings.admin.settings.videoRetention')}: 7`).props.onPress as () => void)();
      tree = renderTab(props);
      expect(textContent(tree)).not.toContain(t('meetings.admin.settings.errorInvalid'));
      expect(findPrimaryButton(tree).props.disabled).toBe(false);
    });

    it('clamps video retention when lowering audio retention and blocks invalid video selection', () => {
      const props = makeProps({
        query: makeQuery(
          makeFullData({
            settings: { audioRetentionDays: 30, videoRetentionDays: 30, textRetentionDays: 90 },
          }),
        ),
      });
      let tree = renderTab(props);

      // Selecting audio=7 clamps video from 30 -> 7 automatically.
      (findChip(tree, `${t('meetings.admin.settings.audioRetention')}: 7`).props.onPress as () => void)();
      tree = renderTab(props);
      expect(findChip(tree, `${t('meetings.admin.settings.audioRetention')}: 7`).props.selected).toBe(true);
      expect(findChip(tree, `${t('meetings.admin.settings.videoRetention')}: 7`).props.selected).toBe(true);
      expect(findChip(tree, `${t('meetings.admin.settings.videoRetention')}: 30`).props.disabled).toBe(true);
      expect(textContent(tree)).not.toContain(t('meetings.admin.settings.errorInvalid'));

      // Attempting to invoke disabled video=30 handler directly is rejected.
      (findChip(tree, `${t('meetings.admin.settings.videoRetention')}: 30`).props.onPress as () => void)();
      tree = renderTab(props);
      expect(findChip(tree, `${t('meetings.admin.settings.videoRetention')}: 7`).props.selected).toBe(true);
    });
  });

  describe('3. Partial-payload safety and retryable error recovery', () => {
    it('renders only valid sections without throwing on partial or malformed payloads', async () => {
      // Only settings present.
      const onlySettingsTree = renderTab(
        makeProps({
          query: makeQuery({ settings: { audioRetentionDays: 30, videoRetentionDays: 7, textRetentionDays: 90 } }),
        }),
      );
      expect(textContent(onlySettingsTree)).toContain(t('meetings.admin.settings.audioRetention'));
      expect(textContent(onlySettingsTree)).not.toContain(t('meetings.admin.settings.consentPolicy'));
      expect(textContent(onlySettingsTree)).not.toContain(t('meetings.admin.settings.minutesEsign'));

      // Only consentPolicy present.
      resetHooks();
      const onSaveConsent = vi.fn(async () => true);
      const onlyConsentTree = renderTab(
        makeProps({
          query: makeQuery({ consentPolicy: { policy: 'standard' } }),
          onSaveConsent,
        }),
      );
      expect(textContent(onlyConsentTree)).not.toContain(t('meetings.admin.settings.audioRetention'));
      expect(textContent(onlyConsentTree)).toContain(t('meetings.admin.settings.consentPolicy'));
      expect(textContent(onlyConsentTree)).not.toContain(t('meetings.admin.settings.minutesEsign'));
      const strictLabel = `${t('meetings.admin.settings.consentPolicy')}: ${t('meetings.admin.settings.consentPolicy.strict')}`;
      await (findChip(onlyConsentTree, strictLabel).props.onPress as () => Promise<void> | void)();
      expect(onSaveConsent).toHaveBeenCalledWith('strict');

      // Only minutesEsign present.
      resetHooks();
      const onSaveEsign = vi.fn(async () => true);
      const onlyEsignTree = renderTab(
        makeProps({
          query: makeQuery({ minutesEsign: { enabled: false } }),
          onSaveEsign,
        }),
      );
      expect(textContent(onlyEsignTree)).not.toContain(t('meetings.admin.settings.audioRetention'));
      expect(textContent(onlyEsignTree)).not.toContain(t('meetings.admin.settings.consentPolicy'));
      expect(textContent(onlyEsignTree)).toContain(t('meetings.admin.settings.minutesEsign'));
      const esignOnLabel = `${t('meetings.admin.settings.minutesEsign')}: ${t('meetings.admin.settings.minutesEsign.on')}`;
      await (findChip(onlyEsignTree, esignOnLabel).props.onPress as () => Promise<void> | void)();
      expect(onSaveEsign).toHaveBeenCalledWith(true);

      // Invalid consentPolicy/minutesEsign values and empty payload fail closed without crashing.
      resetHooks();
      const bogusTree = renderTab(
        makeProps({
          query: makeQuery({
            settings: null,
            consentPolicy: { policy: 'unknown' },
            minutesEsign: { enabled: 'yes' },
          }),
        }),
      );
      expect(findAllByType(bogusTree, stubComponents.ChoiceChip)).toHaveLength(0);
    });

    it('renders a guarded Retry SecondaryButton on query.isError and serializes rapid taps via retryingRef', async () => {
      const refetchDeferred = createDeferred<unknown>();
      const refetch = vi
        .fn<() => Promise<unknown>>()
        .mockImplementationOnce(() => refetchDeferred.promise)
        .mockRejectedValueOnce(new Error('transient network error'))
        .mockResolvedValueOnce({});

      const props = makeProps({
        query: makeQuery(undefined, { isError: true, isFetching: false, refetch }),
      });
      let tree = renderTab(props);

      const retryBtn = findSecondaryButton(tree, t('meetings.prep.retry'));
      expect(retryBtn.props.disabled).toBe(false);
      expect(retryBtn.props.busy).toBe(false);

      // Three rapid taps before re-render invoke query.refetch() only once.
      (retryBtn.props.onPress as () => void)();
      (retryBtn.props.onPress as () => void)();
      (retryBtn.props.onPress as () => void)();
      expect(refetch).toHaveBeenCalledTimes(1);

      // Resolve first refetch -> lock releases cleanly.
      refetchDeferred.resolve({});
      await refetchDeferred.promise;
      await Promise.resolve();

      // Second tap rejects -> catch swallows and finally releases lock so third tap still works.
      await (retryBtn.props.onPress as () => Promise<void> | void)();
      await Promise.resolve();
      expect(refetch).toHaveBeenCalledTimes(2);

      await (retryBtn.props.onPress as () => Promise<void> | void)();
      expect(refetch).toHaveBeenCalledTimes(3);

      // Disabled when isFetching is true, when isReadOnly is true, or when saving.
      tree = renderTab({
        ...props,
        query: makeQuery(undefined, { isError: true, isFetching: true, refetch }),
      });
      const fetchingRetryBtn = findSecondaryButton(tree, t('meetings.prep.retry'));
      expect(fetchingRetryBtn.props.disabled).toBe(true);
      expect(fetchingRetryBtn.props.busy).toBe(true);
      (fetchingRetryBtn.props.onPress as () => void)();
      expect(refetch).toHaveBeenCalledTimes(3);

      tree = renderTab({
        ...props,
        isReadOnly: true,
        query: makeQuery(undefined, { isError: true, isFetching: false, refetch }),
      });
      const readOnlyRetryBtn = findSecondaryButton(tree, t('meetings.prep.retry'));
      expect(readOnlyRetryBtn.props.disabled).toBe(true);
      (readOnlyRetryBtn.props.onPress as () => void)();
      expect(refetch).toHaveBeenCalledTimes(3);
    });

    it('serializes rapid taps across save, consent, and e-sign mutations synchronously via savingRef', async () => {
      const saveDeferred = createDeferred<boolean>();
      const onSaveSettings = vi.fn(() => saveDeferred.promise);
      const onSaveConsent = vi.fn(async () => true);
      const onSaveEsign = vi.fn(async () => true);
      const props = makeProps({ onSaveSettings, onSaveConsent, onSaveEsign });
      let tree = renderTab(props);

      (findChip(tree, `${t('meetings.admin.settings.audioRetention')}: 90`).props.onPress as () => void)();
      tree = renderTab(props);

      const saveBtn = findPrimaryButton(tree);
      const strictChip = findChip(
        tree,
        `${t('meetings.admin.settings.consentPolicy')}: ${t('meetings.admin.settings.consentPolicy.strict')}`,
      );
      const esignOnChip = findChip(
        tree,
        `${t('meetings.admin.settings.minutesEsign')}: ${t('meetings.admin.settings.minutesEsign.on')}`,
      );

      // Rapid taps before re-render: only the first save fires.
      (saveBtn.props.onPress as () => void)();
      (saveBtn.props.onPress as () => void)();
      (strictChip.props.onPress as () => void)();
      (esignOnChip.props.onPress as () => void)();

      expect(onSaveSettings).toHaveBeenCalledTimes(1);
      expect(onSaveConsent).not.toHaveBeenCalled();
      expect(onSaveEsign).not.toHaveBeenCalled();

      saveDeferred.resolve(true);
      await saveDeferred.promise;
      await Promise.resolve();
    });
  });

  describe('4. Accessibility and source hygiene', () => {
    it('adds accessibilityLabel to ActivityIndicator, radiogroup roles to all 5 option rows, and switches Save label while saving', async () => {
      const saveDeferred = createDeferred<boolean>();
      const onSaveSettings = vi.fn(() => saveDeferred.promise);
      const props = makeProps({
        query: makeQuery(makeFullData(), { isLoading: true }),
        onSaveSettings,
      });
      let tree = renderTab(props);

      // ActivityIndicator carries loading accessibilityLabel.
      const indicators = findAllByType(tree, stubComponents.ActivityIndicator);
      expect(indicators).toHaveLength(1);
      expect(indicators[0]?.props.accessibilityLabel).toBe(t('meetings.detail.audio.loading'));

      // All 5 choice-chip groups expose accessibilityRole="radiogroup" and localized accessibilityLabel.
      const radioGroups = findAllByType(tree, stubComponents.View).filter(
        (v) => v.props.accessibilityRole === 'radiogroup',
      );
      expect(radioGroups.map((v) => v.props.accessibilityLabel)).toEqual([
        t('meetings.admin.settings.audioRetention'),
        t('meetings.admin.settings.videoRetention'),
        t('meetings.admin.settings.textRetention'),
        t('meetings.admin.settings.consentPolicy'),
        t('meetings.admin.settings.minutesEsign'),
      ]);

      // Idle Save label -> saving label while busy -> back to idle Save label.
      expect(findPrimaryButton(tree).props.label).toBe(t('meetings.admin.settings.save'));
      (findChip(tree, `${t('meetings.admin.settings.audioRetention')}: 90`).props.onPress as () => void)();
      tree = renderTab(props);
      (findPrimaryButton(tree).props.onPress as () => void)();
      tree = renderTab(props);

      expect(findPrimaryButton(tree).props.busy).toBe(true);
      expect(findPrimaryButton(tree).props.label).toBe(t('meetings.admin.settings.saving'));

      saveDeferred.resolve(true);
      await saveDeferred.promise;
      await Promise.resolve();
      tree = renderTab(props);

      expect(findPrimaryButton(tree).props.busy).toBe(false);
      expect(findPrimaryButton(tree).props.label).toBe(t('meetings.admin.settings.save'));
    });

    it('satisfies SPDX header, no em dash, no kernel-contract import, and no coworker chat UI', () => {
      const src = readFileSync(
        join(MOBILE_ROOT, 'src/screens/meetings/MeetingsOrgSettingsTab.tsx'),
        'utf8',
      );
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(src).not.toContain('\u2014');
      expect(src).not.toContain(['@ludy', 'kernel-contract'].join('/'));
      expect(src).not.toContain('Hỏi ');
    });
  });
});
