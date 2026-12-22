// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile MinutesVersionPublishModal (#10040, Refs #9775):
// session auto-close & memory scrub, close/reopen & language-switch resets, authorization/state
// visibility and load guards, load/publish rejection recovery, stale-hash & source.to mismatch
// guards, runId alignment, epoch-mismatch cleanup, and 100% AI-off manual publishing.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type {
  MinutesVersion,
  TranslationSource,
  TranslationTarget,
  TranslationView,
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

const runtimeHarness = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    epoch: 1,
    sessionState: {
      status: 'active',
      serverUrl: 'https://api.example.test',
      orgSlug: 'org-alpha',
    } as SessionState,
    boundUserId: '00000000-0000-4000-8000-000000000101' as string | null,
    listeners,
    reportKernelError: vi.fn(),
    emitSessionChange() {
      for (const listener of Array.from(listeners)) {
        listener();
      }
    },
  };
});

const queryHarness = vi.hoisted(() => ({ qc: { removeQueries: vi.fn() } }));

const actionsMock = vi.hoisted(() => ({
  loadMeetingTranslationSource: vi.fn(),
  publishMeetingMinutesVersion: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const Modal = (props: Record<string, unknown>) => props;
  const View = (props: Record<string, unknown>) => props;
  const ScrollView = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const TextInput = (props: Record<string, unknown>) => props;
  const ActivityIndicator = (props: Record<string, unknown>) => props;
  const Badge = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const ChoiceChip = (props: Record<string, unknown>) => props;
  const PrimaryButton = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const Title = (props: Record<string, unknown>) => props;
  return {
    Modal,
    View,
    ScrollView,
    Text,
    TextInput,
    ActivityIndicator,
    Badge,
    Banner,
    Body,
    ChoiceChip,
    PrimaryButton,
    SecondaryButton,
    Title,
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

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return { ...actual, useQueryClient: () => queryHarness.qc };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
  Modal: stubComponents.Modal,
  ScrollView: stubComponents.ScrollView,
  Text: stubComponents.Text,
  TextInput: stubComponents.TextInput,
  View: stubComponents.View,
}));

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator: makeTranslator } = await import('../src/i18n.ts');
  const translate = makeTranslator('vi');
  return {
    clientFor: () => ({}),
    meetingsCache: {
      epoch: () => runtimeHarness.epoch,
    },
    session: {
      state: () => runtimeHarness.sessionState,
      boundUserId: () => runtimeHarness.boundUserId,
      subscribe: (listener: () => void) => {
        runtimeHarness.listeners.add(listener);
        return () => {
          runtimeHarness.listeners.delete(listener);
        };
      },
      reportKernelError: (err: unknown) => runtimeHarness.reportKernelError(err),
    },
    t: translate,
  };
});

vi.mock('../src/ui/parts.tsx', () => ({
  Badge: stubComponents.Badge,
  Banner: stubComponents.Banner,
  Body: stubComponents.Body,
  ChoiceChip: stubComponents.ChoiceChip,
  PrimaryButton: stubComponents.PrimaryButton,
  SecondaryButton: stubComponents.SecondaryButton,
  Title: stubComponents.Title,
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

vi.mock('../src/screens/meetings/actions.ts', () => ({
  loadMeetingTranslationSource: (...args: unknown[]) =>
    actionsMock.loadMeetingTranslationSource(...args),
  publishMeetingMinutesVersion: (...args: unknown[]) =>
    actionsMock.publishMeetingMinutesVersion(...args),
}));

const { MinutesVersionPublishModal } = await import(
  '../src/screens/meetings/MinutesVersionPublishModal.tsx'
);

type ModalProps = Parameters<typeof MinutesVersionPublishModal>[0];

const t = createTranslator('vi');
const SERVER = 'https://api.example.test';
const OTHER_SERVER = 'https://other.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const ITEM_1 = '00000000-0000-4000-8000-000000000301';
const RUN_EN = '00000000-0000-4000-8000-000000000501';
const RUN_JA = '00000000-0000-4000-8000-000000000502';
const HASH_V1 = 'a'.repeat(64);
const HASH_V2 = 'b'.repeat(64);

function makeSource(
  to: TranslationTarget = 'en',
  hash = HASH_V1,
): TranslationSource {
  return {
    meetingId: MEETING_1,
    stage: 'published',
    from: 'vi',
    to,
    hash,
    segments: [
      { key: 'summary', text: 'Tóm tắt cuộc họp.' },
      { key: `item:${ITEM_1}`, text: 'Gửi báo giá cho khách.' },
    ],
  };
}

function makeFreshTranslation(to: TranslationTarget = 'en'): TranslationView {
  return {
    stage: 'published',
    from: 'vi',
    to,
    stale: false,
    createdAt: '2026-12-18T10:00:00.000Z',
    segments: [
      { key: 'summary', text: 'Meeting summary.', state: 'ok', codes: [] },
      { key: `item:${ITEM_1}`, text: 'Send quote to customer.', state: 'ok', codes: [] },
    ],
  };
}

function makeProps(overrides: Partial<ModalProps> = {}): ModalProps {
  return {
    visible: true,
    meetingId: MEETING_1,
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'owner',
    isRecorder: true,
    hasPublishedMinutes: true,
    resultsRestricted: false,
    isReadOnly: false,
    accessRevoked: false,
    targetLanguages: ['en', 'ja'] as readonly TranslationTarget[],
    initialLanguage: 'en',
    freshTranslations: [] as readonly TranslationView[],
    publishedVersions: [] as readonly MinutesVersion[],
    runIdsByLanguage: {},
    onPublished: vi.fn(),
    onClose: vi.fn(),
    onScopeRevoked: vi.fn(),
    onMeetingNotFound: vi.fn(),
    ...overrides,
  };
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

function findButtonByLabel(
  node: ReactNode,
  component: unknown,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, component).find((el) => el.props['label'] === label);
}

function createModalDriver() {
  let latestProps: ModalProps | null = null;
  let latestTree: ReactElement<Record<string, unknown>> | null = null;

  function renderOnce(props: ModalProps): ReactElement<Record<string, unknown>> {
    latestProps = props;
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
    const tree = MinutesVersionPublishModal(props) as ReactElement<Record<string, unknown>>;
    latestTree = tree;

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

  function render(props: ModalProps): ReactElement<Record<string, unknown>> {
    let tree = renderOnce(props);
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      tree = renderOnce(props);
    }
    if (safety >= 25) {
      throw new Error('MinutesVersionPublishModal exceeded render convergence limit');
    }
    return tree;
  }

  function flushDirty(): ReactElement<Record<string, unknown>> {
    if (!latestProps) {
      throw new Error('Cannot flush before initial render');
    }
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      renderOnce(latestProps);
    }
    if (!latestTree) {
      throw new Error('Missing rendered tree');
    }
    return latestTree;
  }

  async function settle(): Promise<ReactElement<Record<string, unknown>>> {
    for (let round = 0; round < 10; round += 1) {
      for (let tick = 0; tick < 6; tick += 1) {
        await Promise.resolve();
      }
      if (!hookDriver.dirty) break;
      flushDirty();
    }
    if (!latestTree) {
      throw new Error('Missing rendered tree');
    }
    return latestTree;
  }

  function unmount() {
    for (const record of hookDriver.effects) {
      if (record && typeof record.cleanup === 'function') {
        record.cleanup();
      }
    }
    hookDriver.effects = [];
  }

  return {
    render,
    flushDirty,
    settle,
    unmount,
    tree: () => {
      if (!latestTree) throw new Error('No tree rendered yet');
      return latestTree;
    },
  };
}

describe('MinutesVersionPublishModal hardening (#10040)', () => {
  let activeDriver: ReturnType<typeof createModalDriver> | null = null;

  beforeEach(() => {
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

    runtimeHarness.epoch = 1;
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_A,
    };
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.listeners.clear();
    runtimeHarness.reportKernelError.mockReset();

    actionsMock.loadMeetingTranslationSource.mockReset();
    actionsMock.publishMeetingMinutesVersion.mockReset();
    activeDriver = createModalDriver();
  });

  afterEach(() => {
    activeDriver?.unmount();
    activeDriver = null;
  });

  it('subscribes to session while visible and auto-closes + scrubs source and draft on sign-out, lock, org/server/user switch, and read-only', async () => {
    const scenarios: Array<{
      name: string;
      mutate: () => void;
    }> = [
      {
        name: 'sign-out',
        mutate: () => {
          runtimeHarness.sessionState = { status: 'signed-out', notice: null };
        },
      },
      {
        name: 'lock',
        mutate: () => {
          runtimeHarness.sessionState = { status: 'locked', serverUrl: SERVER };
        },
      },
      {
        name: 'org switch',
        mutate: () => {
          runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
        },
      },
      {
        name: 'server switch',
        mutate: () => {
          runtimeHarness.sessionState = {
            status: 'active',
            serverUrl: OTHER_SERVER,
            orgSlug: ORG_A,
          };
        },
      },
      {
        name: 'user switch',
        mutate: () => {
          runtimeHarness.boundUserId = USER_2;
        },
      },
      {
        name: 'read-only transition',
        mutate: () => {
          runtimeHarness.sessionState = {
            status: 'active',
            serverUrl: SERVER,
            orgSlug: ORG_A,
            readOnly: true,
          };
        },
      },
    ];

    for (const scenario of scenarios) {
      // Fresh hook + runtime state per transition scenario
      activeDriver!.unmount();
      hookDriver.states = [];
      hookDriver.refs = [];
      hookDriver.memos = [];
      hookDriver.effects = [];
      runtimeHarness.epoch = 1;
      runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
      runtimeHarness.boundUserId = USER_1;
      runtimeHarness.listeners.clear();
      actionsMock.loadMeetingTranslationSource.mockReset();
      actionsMock.loadMeetingTranslationSource.mockResolvedValue({
        ok: true,
        value: makeSource('en', HASH_V1),
      });

      const onClose = vi.fn();
      const props = makeProps({ onClose });
      const driver = createModalDriver();
      activeDriver = driver;

      driver.render(props);
      let tree = await driver.settle();
      expect(runtimeHarness.listeners.size, scenario.name).toBe(1);

      // Type into draft to confirm in-memory draft is scrubbed on session transition
      const inputs = findElementsByType(tree, stubComponents.TextInput);
      expect(inputs.length, scenario.name).toBe(2);
      (inputs[0]!.props['onChangeText'] as (v: string) => void)('Sensitive draft');
      tree = driver.flushDirty();
      expect(findElementsByType(tree, stubComponents.TextInput)[0]?.props['value']).toBe(
        'Sensitive draft',
      );

      // Benign session notification (same active online tenant) must NOT close or scrub
      runtimeHarness.emitSessionChange();
      tree = driver.flushDirty();
      expect(onClose, `${scenario.name} benign`).not.toHaveBeenCalled();
      expect(findElementsByType(tree, stubComponents.TextInput)[0]?.props['value']).toBe(
        'Sensitive draft',
      );

      // Trigger invalid session transition
      scenario.mutate();
      runtimeHarness.emitSessionChange();
      tree = driver.flushDirty();

      expect(onClose, scenario.name).toHaveBeenCalledTimes(1);
      // Both source and draft are cleared immediately (TextInputs gone)
      expect(findElementsByType(tree, stubComponents.TextInput), scenario.name).toHaveLength(0);
    }

    // The subscription is held while hidden too (#11644), and a notification then closes nothing
    activeDriver!.unmount();
    hookDriver.states = [];
    hookDriver.refs = [];
    hookDriver.memos = [];
    hookDriver.effects = [];
    runtimeHarness.listeners.clear();
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    runtimeHarness.boundUserId = USER_1;
    const closedDriver = createModalDriver();
    activeDriver = closedDriver;
    const onCloseHidden = vi.fn();
    closedDriver.render(makeProps({ visible: false, onClose: onCloseHidden }));
    expect(runtimeHarness.listeners.size).toBe(1);
    runtimeHarness.sessionState = { status: 'signed-out', notice: null };
    runtimeHarness.emitSessionChange();
    closedDriver.flushDirty();
    expect(onCloseHidden).not.toHaveBeenCalled();
    closedDriver.unmount();
    expect(runtimeHarness.listeners.size).toBe(0);
  });

  it('resets source, draft, errors, and sequence refs on close/reopen and language switch, and renders effectiveLang on chips/badge', async () => {
    const enSource = makeSource('en', HASH_V1);
    const jaLoadDeferred = createDeferred<{ ok: true; value: TranslationSource }>();
    const publishDeferred = createDeferred<{
      ok: true;
      value: { meetingId: string; language: TranslationTarget; segments: number };
    }>();

    actionsMock.loadMeetingTranslationSource
      .mockResolvedValueOnce({ ok: true, value: enSource })
      .mockReturnValueOnce(jaLoadDeferred.promise);
    actionsMock.publishMeetingMinutesVersion.mockReturnValueOnce(publishDeferred.promise);

    const onPublished = vi.fn();
    const onClose = vi.fn();
    const props = makeProps({
      initialLanguage: 'en',
      targetLanguages: ['en', 'ja'],
      onPublished,
      onClose,
    });

    const driver = activeDriver!;
    driver.render(props);
    let tree = await driver.settle();

    // Fill both segments for EN
    const inputs = findElementsByType(tree, stubComponents.TextInput);
    (inputs[0]!.props['onChangeText'] as (v: string) => void)('English summary');
    (inputs[1]!.props['onChangeText'] as (v: string) => void)('Send quote');
    tree = driver.flushDirty();

    // Tapping already-selected EN chip must be a safe no-op (keeps draft intact, no extra load)
    const enChip = findButtonByLabel(
      tree,
      stubComponents.ChoiceChip,
      t('meetings.detail.translation.lang.en'),
    );
    expect(enChip?.props['selected']).toBe(true);
    (enChip!.props['onPress'] as () => void)();
    tree = driver.flushDirty();
    expect(actionsMock.loadMeetingTranslationSource).toHaveBeenCalledTimes(1);
    expect(findElementsByType(tree, stubComponents.TextInput)[0]?.props['value']).toBe(
      'English summary',
    );

    // Switch to JA chip: clears EN source/draft immediately before JA load finishes
    const jaChip = findButtonByLabel(
      tree,
      stubComponents.ChoiceChip,
      t('meetings.detail.translation.lang.ja'),
    );
    expect(jaChip?.props['selected']).toBe(false);
    (jaChip!.props['onPress'] as () => void)();
    tree = driver.flushDirty();

    expect(findElementsByType(tree, stubComponents.TextInput)).toHaveLength(0);
    expect(findElementsByType(tree, stubComponents.ActivityIndicator)).toHaveLength(1);
    expect(
      findButtonByLabel(tree, stubComponents.ChoiceChip, t('meetings.detail.translation.lang.ja'))
        ?.props['selected'],
    ).toBe(true);

    // Resolve JA source and start publish, then close modal mid-publish
    jaLoadDeferred.resolve({ ok: true, value: makeSource('ja', HASH_V2) });
    tree = await driver.settle();
    const jaInputs = findElementsByType(tree, stubComponents.TextInput);
    (jaInputs[0]!.props['onChangeText'] as (v: string) => void)('会議の要約');
    (jaInputs[1]!.props['onChangeText'] as (v: string) => void)('見積書を送付');
    tree = driver.flushDirty();

    const submitBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.minutesVersion.modal.submit'),
    );
    expect(submitBtn?.props['disabled']).toBe(false);
    (submitBtn!.props['onPress'] as () => void)();
    tree = driver.flushDirty();
    expect(actionsMock.publishMeetingMinutesVersion).toHaveBeenCalledTimes(1);

    // Close modal (visible: true -> false) while publish is still in flight
    driver.render({ ...props, visible: false });
    tree = await driver.settle();
    expect(findElementsByType(tree, stubComponents.Modal)[0]?.props['visible']).toBe(false);
    expect(findElementsByType(tree, stubComponents.TextInput)).toHaveLength(0);

    // Late publish resolution after close is ignored because publishSeqRef bumped on close
    publishDeferred.resolve({ ok: true, value: { meetingId: MEETING_1, language: 'ja', segments: 2 } });
    await driver.settle();
    expect(onPublished).not.toHaveBeenCalled();

    // Reopen with single target language ['en'] and initialLanguage='en':
    // Badge must immediately render effectiveLang ('en'), not stale selectedLang ('ja')
    const reopenDeferred = createDeferred<{ ok: true; value: TranslationSource }>();
    actionsMock.loadMeetingTranslationSource.mockReturnValueOnce(reopenDeferred.promise);
    driver.render({
      ...props,
      visible: true,
      targetLanguages: ['en'],
      initialLanguage: 'en',
    });
    const reopenTree = driver.tree();
    const badges = findElementsByType(reopenTree, stubComponents.Badge);
    expect(badges[0]?.props['label']).toBe(t('meetings.detail.translation.lang.en'));
  });

  it('gates modal visibility and source loading on all authorization/state props and resets sourceLoading if a guard trips mid-load', async () => {
    const blockedCases: Array<{ name: string; overrides: Partial<ModalProps> }> = [
      { name: 'not recorder', overrides: { isRecorder: false } },
      { name: 'viewer role', overrides: { role: 'viewer' } },
      { name: 'no published minutes', overrides: { hasPublishedMinutes: false } },
      { name: 'results restricted', overrides: { resultsRestricted: true } },
      { name: 'read-only offline', overrides: { isReadOnly: true } },
      { name: 'access revoked', overrides: { accessRevoked: true } },
    ];

    for (const tc of blockedCases) {
      activeDriver!.unmount();
      hookDriver.states = [];
      hookDriver.refs = [];
      hookDriver.memos = [];
      hookDriver.effects = [];
      actionsMock.loadMeetingTranslationSource.mockReset();

      const driver = createModalDriver();
      activeDriver = driver;
      const tree = driver.render(makeProps({ visible: true, ...tc.overrides }));
      expect(findElementsByType(tree, stubComponents.Modal)[0]?.props['visible'], tc.name).toBe(
        false,
      );
      expect(actionsMock.loadMeetingTranslationSource, tc.name).not.toHaveBeenCalled();
    }

    // Mid-load guard trip: start loading, then flip resultsRestricted=true
    activeDriver!.unmount();
    hookDriver.states = [];
    hookDriver.refs = [];
    hookDriver.memos = [];
    hookDriver.effects = [];
    actionsMock.loadMeetingTranslationSource.mockReset();

    const pendingLoad = createDeferred<{ ok: true; value: TranslationSource }>();
    actionsMock.loadMeetingTranslationSource.mockReturnValueOnce(pendingLoad.promise);

    const driver = createModalDriver();
    activeDriver = driver;
    const onCloseMidLoad = vi.fn();
    const baseProps = makeProps({ onClose: onCloseMidLoad });
    let tree = driver.render(baseProps);
    expect(findElementsByType(tree, stubComponents.ActivityIndicator)).toHaveLength(1);

    // Guard trips mid-load
    tree = driver.render({ ...baseProps, resultsRestricted: true });
    expect(findElementsByType(tree, stubComponents.Modal)[0]?.props['visible']).toBe(false);
    expect(findElementsByType(tree, stubComponents.ActivityIndicator)).toHaveLength(0);
    expect(onCloseMidLoad).toHaveBeenCalledTimes(1);

    // Late resolution must not restore stale source
    pendingLoad.resolve({ ok: true, value: makeSource('en', HASH_V1) });
    tree = await driver.settle();
    expect(findElementsByType(tree, stubComponents.TextInput)).toHaveLength(0);
    expect(findElementsByType(tree, stubComponents.ActivityIndicator)).toHaveLength(0);
  });

  it('recovers cleanly from unexpected loadMeetingTranslationSource rejection and supports retry', async () => {
    actionsMock.loadMeetingTranslationSource
      .mockRejectedValueOnce(new Error('transport exploded'))
      .mockResolvedValueOnce({ ok: true, value: makeSource('en', HASH_V1) });

    const driver = activeDriver!;
    driver.render(makeProps());
    let tree = await driver.settle();

    // Spinner cleared, safe localized error banner shown, Reload button enabled
    expect(findElementsByType(tree, stubComponents.ActivityIndicator)).toHaveLength(0);
    expect(findElementsByType(tree, stubComponents.TextInput)).toHaveLength(0);
    const bodies = findElementsByType(tree, stubComponents.Body);
    expect(bodies.some((b) => b.props['children'] === t('meetings.detail.error.refused'))).toBe(
      true,
    );

    const reloadBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.minutesVersion.modal.reloadSource'),
    );
    expect(reloadBtn).toBeDefined();
    expect(reloadBtn?.props['disabled']).toBe(false);

    // Tap Reload -> recovers cleanly
    (reloadBtn!.props['onPress'] as () => void)();
    tree = await driver.settle();
    expect(actionsMock.loadMeetingTranslationSource).toHaveBeenCalledTimes(2);
    expect(findElementsByType(tree, stubComponents.TextInput)).toHaveLength(2);
  });

  it('blocks resubmission on stale-hash errors, keeps stale banner visible during edits, and recovers on Reload', async () => {
    actionsMock.loadMeetingTranslationSource
      .mockResolvedValueOnce({ ok: true, value: makeSource('en', HASH_V1) })
      .mockResolvedValueOnce({ ok: true, value: makeSource('en', HASH_V2) });
    actionsMock.publishMeetingMinutesVersion
      .mockResolvedValueOnce({ ok: false, reason: 'minutes-version-stale' })
      .mockResolvedValueOnce({
        ok: true,
        value: { meetingId: MEETING_1, language: 'en', segments: 2 },
      });

    const onPublished = vi.fn();
    const onClose = vi.fn();
    const driver = activeDriver!;
    driver.render(makeProps({ onPublished, onClose }));
    let tree = await driver.settle();

    // Copy original into both segments (100% AI-off manual flow)
    const copyButtons = findElementsByType(tree, stubComponents.SecondaryButton).filter(
      (b) => b.props['label'] === t('meetings.detail.minutesVersion.modal.copyOriginal'),
    );
    expect(copyButtons).toHaveLength(2);
    (copyButtons[0]!.props['onPress'] as () => void)();
    (copyButtons[1]!.props['onPress'] as () => void)();
    tree = driver.flushDirty();

    // Submit -> server reports minutes-version-stale
    let submitBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.minutesVersion.modal.submit'),
    );
    expect(submitBtn?.props['disabled']).toBe(false);
    (submitBtn!.props['onPress'] as () => void)();
    tree = await driver.settle();

    // Submit is now disabled because isStaleError === true; invoking onPress fires zero RPCs
    submitBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.minutesVersion.modal.submit'),
    );
    expect(submitBtn?.props['disabled']).toBe(true);
    (submitBtn!.props['onPress'] as () => void)();
    await driver.settle();
    expect(actionsMock.publishMeetingMinutesVersion).toHaveBeenCalledTimes(1);

    // Editing a segment while isStaleError is active must NOT hide the Reload button
    const firstInput = findElementsByType(tree, stubComponents.TextInput)[0]!;
    (firstInput.props['onChangeText'] as (v: string) => void)('Edited while stale');
    tree = driver.flushDirty();
    const reloadBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.minutesVersion.modal.reloadSource'),
    );
    expect(reloadBtn).toBeDefined();
    expect(reloadBtn?.props['disabled']).toBe(false);

    // Reload clears isStaleError and fetches HASH_V2
    (reloadBtn!.props['onPress'] as () => void)();
    tree = await driver.settle();
    expect(actionsMock.loadMeetingTranslationSource).toHaveBeenCalledTimes(2);

    const newInputs = findElementsByType(tree, stubComponents.TextInput);
    (newInputs[0]!.props['onChangeText'] as (v: string) => void)('Fresh summary');
    (newInputs[1]!.props['onChangeText'] as (v: string) => void)('Fresh item');
    tree = driver.flushDirty();

    submitBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.minutesVersion.modal.submit'),
    );
    expect(submitBtn?.props['disabled']).toBe(false);
    (submitBtn!.props['onPress'] as () => void)();
    await driver.settle();

    expect(actionsMock.publishMeetingMinutesVersion).toHaveBeenCalledTimes(2);
    expect(actionsMock.publishMeetingMinutesVersion.mock.calls[1]?.[1]).toMatchObject({
      hash: HASH_V2,
      language: 'en',
      runId: null,
    });
    expect(onPublished).toHaveBeenCalledWith('en');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('disables Submit when source.to !== effectiveLang and aligns runId strictly with source.to', async () => {
    // 1. Mismatched source.to ('ja') while effectiveLang is 'en' -> Submit disabled & blocked
    actionsMock.loadMeetingTranslationSource.mockResolvedValueOnce({
      ok: true,
      value: makeSource('ja', HASH_V1),
    });

    const driver = activeDriver!;
    driver.render(makeProps({ initialLanguage: 'en', targetLanguages: ['en', 'ja'] }));
    let tree = await driver.settle();

    const inputs = findElementsByType(tree, stubComponents.TextInput);
    (inputs[0]!.props['onChangeText'] as (v: string) => void)('Summary');
    (inputs[1]!.props['onChangeText'] as (v: string) => void)('Item');
    tree = driver.flushDirty();

    const submitBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.minutesVersion.modal.submit'),
    );
    expect(submitBtn?.props['disabled']).toBe(true);
    (submitBtn!.props['onPress'] as () => void)();
    await driver.settle();
    expect(actionsMock.publishMeetingMinutesVersion).not.toHaveBeenCalled();

    // 2. Strict runId lookup: fresh translation exists for 'en' only, runIdsByLanguage has both
    activeDriver!.unmount();
    hookDriver.states = [];
    hookDriver.refs = [];
    hookDriver.memos = [];
    hookDriver.effects = [];
    actionsMock.loadMeetingTranslationSource.mockReset();
    actionsMock.publishMeetingMinutesVersion.mockReset();

    actionsMock.loadMeetingTranslationSource.mockResolvedValueOnce({
      ok: true,
      value: makeSource('ja', HASH_V1),
    });
    actionsMock.publishMeetingMinutesVersion.mockResolvedValueOnce({
      ok: true,
      value: { meetingId: MEETING_1, language: 'ja', segments: 2 },
    });

    const driver2 = createModalDriver();
    activeDriver = driver2;
    driver2.render(
      makeProps({
        initialLanguage: 'ja',
        targetLanguages: ['en', 'ja'],
        freshTranslations: [makeFreshTranslation('en')],
        runIdsByLanguage: { en: RUN_EN, ja: RUN_JA },
      }),
    );
    tree = await driver2.settle();
    const jaInputs = findElementsByType(tree, stubComponents.TextInput);
    (jaInputs[0]!.props['onChangeText'] as (v: string) => void)('要約');
    (jaInputs[1]!.props['onChangeText'] as (v: string) => void)('タスク');
    tree = driver2.flushDirty();

    const jaSubmit = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.minutesVersion.modal.submit'),
    );
    expect(jaSubmit?.props['disabled']).toBe(false);
    (jaSubmit!.props['onPress'] as () => void)();
    await driver2.settle();

    // No fresh translation for 'ja', so runId MUST be null despite runIdsByLanguage.ja existing
    expect(actionsMock.publishMeetingMinutesVersion).toHaveBeenCalledTimes(1);
    expect(actionsMock.publishMeetingMinutesVersion.mock.calls[0]?.[1]).toMatchObject({
      language: 'ja',
      runId: null,
    });

    // 3. When fresh translation DOES match source.to ('en'), runId attaches RUN_EN
    activeDriver!.unmount();
    hookDriver.states = [];
    hookDriver.refs = [];
    hookDriver.memos = [];
    hookDriver.effects = [];
    actionsMock.loadMeetingTranslationSource.mockReset();
    actionsMock.publishMeetingMinutesVersion.mockReset();

    actionsMock.loadMeetingTranslationSource.mockResolvedValueOnce({
      ok: true,
      value: makeSource('en', HASH_V1),
    });
    actionsMock.publishMeetingMinutesVersion.mockResolvedValueOnce({
      ok: true,
      value: { meetingId: MEETING_1, language: 'en', segments: 2 },
    });

    const driver3 = createModalDriver();
    activeDriver = driver3;
    driver3.render(
      makeProps({
        initialLanguage: 'en',
        targetLanguages: ['en', 'ja'],
        freshTranslations: [makeFreshTranslation('en')],
        runIdsByLanguage: { en: RUN_EN, ja: RUN_JA },
      }),
    );
    tree = await driver3.settle();
    const enSubmit = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.minutesVersion.modal.submit'),
    );
    expect(enSubmit?.props['disabled']).toBe(false);
    (enSubmit!.props['onPress'] as () => void)();
    await driver3.settle();

    expect(actionsMock.publishMeetingMinutesVersion.mock.calls[0]?.[1]).toMatchObject({
      language: 'en',
      runId: RUN_EN,
    });
  });

  it('clears stale state and closes the modal when tenant epoch changes during load or submit', async () => {
    // 1. Epoch changes during load
    const loadDeferred = createDeferred<{ ok: true; value: TranslationSource }>();
    actionsMock.loadMeetingTranslationSource.mockReturnValueOnce(loadDeferred.promise);
    const onCloseLoad = vi.fn();

    const driver = activeDriver!;
    driver.render(makeProps({ onClose: onCloseLoad }));
    runtimeHarness.epoch += 1;
    loadDeferred.resolve({ ok: true, value: makeSource('en', HASH_V1) });
    let tree = await driver.settle();

    expect(onCloseLoad).toHaveBeenCalledTimes(1);
    expect(findElementsByType(tree, stubComponents.TextInput)).toHaveLength(0);

    // 2. Epoch changes during submit
    activeDriver!.unmount();
    hookDriver.states = [];
    hookDriver.refs = [];
    hookDriver.memos = [];
    hookDriver.effects = [];
    actionsMock.loadMeetingTranslationSource.mockReset();
    actionsMock.publishMeetingMinutesVersion.mockReset();

    actionsMock.loadMeetingTranslationSource.mockResolvedValueOnce({
      ok: true,
      value: makeSource('en', HASH_V1),
    });
    const submitDeferred = createDeferred<{
      ok: true;
      value: { meetingId: string; language: TranslationTarget; segments: number };
    }>();
    actionsMock.publishMeetingMinutesVersion.mockReturnValueOnce(submitDeferred.promise);

    const onPublished = vi.fn();
    const onCloseSubmit = vi.fn();
    const driver2 = createModalDriver();
    activeDriver = driver2;
    driver2.render(
      makeProps({
        freshTranslations: [makeFreshTranslation('en')],
        onPublished,
        onClose: onCloseSubmit,
      }),
    );
    tree = await driver2.settle();
    expect(findElementsByType(tree, stubComponents.TextInput)).toHaveLength(2);

    const submitBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.minutesVersion.modal.submit'),
    );
    (submitBtn!.props['onPress'] as () => void)();
    driver2.flushDirty();

    runtimeHarness.epoch += 1;
    submitDeferred.resolve({ ok: true, value: { meetingId: MEETING_1, language: 'en', segments: 2 } });
    tree = await driver2.settle();

    expect(onPublished).not.toHaveBeenCalled();
    expect(onCloseSubmit).toHaveBeenCalledTimes(1);
    expect(findElementsByType(tree, stubComponents.TextInput)).toHaveLength(0);
  });

  it('scrubs state and invokes onScopeRevoked / onMeetingNotFound on auth, module-disabled, or not-found outcomes, and preserves mobile source hygiene', async () => {
    actionsMock.loadMeetingTranslationSource.mockResolvedValueOnce({
      ok: false,
      reason: 'auth',
    });
    const onScopeRevoked = vi.fn();
    const onClose = vi.fn();
    const driver = activeDriver!;
    driver.render(makeProps({ onScopeRevoked, onClose }));
    await driver.settle();
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Not-found on submit
    activeDriver!.unmount();
    hookDriver.states = [];
    hookDriver.refs = [];
    hookDriver.memos = [];
    hookDriver.effects = [];
    actionsMock.loadMeetingTranslationSource.mockReset();
    actionsMock.publishMeetingMinutesVersion.mockReset();

    actionsMock.loadMeetingTranslationSource.mockResolvedValueOnce({
      ok: true,
      value: makeSource('en', HASH_V1),
    });
    actionsMock.publishMeetingMinutesVersion.mockResolvedValueOnce({
      ok: false,
      reason: 'not-found',
    });
    const onMeetingNotFound = vi.fn();
    const onClose2 = vi.fn();
    const driver2 = createModalDriver();
    activeDriver = driver2;
    driver2.render(
      makeProps({
        freshTranslations: [makeFreshTranslation('en')],
        onMeetingNotFound,
        onClose: onClose2,
      }),
    );
    let tree = await driver2.settle();
    const submitBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.detail.minutesVersion.modal.submit'),
    );
    (submitBtn!.props['onPress'] as () => void)();
    tree = await driver2.settle();
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);
    expect(onClose2).toHaveBeenCalledTimes(1);
    expect(findElementsByType(tree, stubComponents.TextInput)).toHaveLength(0);

    // Source hygiene check on MinutesVersionPublishModal.tsx
    const modalPath = join(
      import.meta.dirname,
      '..',
      'src',
      'screens',
      'meetings',
      'MinutesVersionPublishModal.tsx',
    );
    const modalSrc = readFileSync(modalPath, 'utf8');
    const forbiddenContractRef = ['@ludy', 'kernel-contract'].join('/');
    expect(modalSrc).not.toContain(forbiddenContractRef);
    expect(modalSrc).not.toContain('\u2014');
    expect(modalSrc).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
    expect(modalSrc).toContain('session.subscribe(');
  });
});
