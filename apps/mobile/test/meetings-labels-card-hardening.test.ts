// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regression suite for Mobile MeetingLabelsCard (#11693):
// strict fail-closed userId binding and render-time session gating, TanStack Query cache purge
// on session transitions/revocation/not-found, fenced onKernelError/onScopeRevoked/onMeetingNotFound
// callbacks, Retry ref-lock and finite positive retryAfterSeconds sanitization, Hermes-safe Unicode
// display hygiene and invisible-only draft handling, and alert/live-region accessibility.

import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { MeetingLabelItem, MeetingListItem } from '../src/screens/meetings/model.ts';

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
  style?: string;
  onPress?: () => void;
}

interface AlertOptionsArg {
  cancelable?: boolean;
  onDismiss?: () => void;
}

interface AlertCall {
  title: string;
  message: string;
  buttons: AlertButtonArg[];
  options?: AlertOptionsArg;
}

interface RegisteredLabelsQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
}

interface MockLabelsQueryState {
  data: MeetingLabelItem[] | undefined;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  error:
    | (Error & {
        reason?: string;
        retryAfterSeconds?: number | null;
        epoch?: number;
        scope?: string;
      })
    | null;
  refetch: ReturnType<typeof vi.fn>;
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
    clientFor: vi.fn((serverUrl: string) => ({ serverUrl })),
    emitSessionChange() {
      for (const listener of Array.from(listeners)) {
        listener();
      }
    },
  };
});

const alertHarness = vi.hoisted(() => ({
  calls: [] as AlertCall[],
  alert: vi.fn(
    (title: string, message: string, buttons?: AlertButtonArg[], options?: AlertOptionsArg) => {
      alertHarness.calls.push({
        title,
        message,
        buttons: buttons ?? [],
        ...(options ? { options } : {}),
      });
    },
  ),
}));

const queryHarness = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  registered: null as RegisteredLabelsQuery | null,
  state: {
    data: [] as MeetingLabelItem[] | undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  } as MockLabelsQueryState,
}));

const actionsMock = vi.hoisted(() => ({
  loadMeetingLabels: vi.fn(),
  addMeetingLabel: vi.fn(),
  removeMeetingLabel: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const View = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const TextInput = (props: Record<string, unknown>) => props;
  const Pressable = (props: Record<string, unknown>) => props;
  const ActivityIndicator = (props: Record<string, unknown>) => props;
  const Badge = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const PrimaryButton = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const SectionHeading = (props: Record<string, unknown>) => props;
  return {
    View,
    Text,
    TextInput,
    Pressable,
    ActivityIndicator,
    Badge,
    Banner,
    Body,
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

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQueryClient: () => queryHarness.qc,
    useQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
    }) => {
      queryHarness.registered = {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
      };
      return queryHarness.state;
    },
  };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
  Alert: {
    alert: (...args: [string, string, AlertButtonArg[]?, AlertOptionsArg?]) =>
      alertHarness.alert(...args),
  },
  Pressable: stubComponents.Pressable,
  Text: stubComponents.Text,
  TextInput: stubComponents.TextInput,
  View: stubComponents.View,
}));

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator: makeTranslator } = await import('../src/i18n.ts');
  const translate = makeTranslator('vi');
  return {
    clientFor: (serverUrl: string) => runtimeHarness.clientFor(serverUrl),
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

vi.mock('../src/screens/meetings/actions.ts', () => ({
  loadMeetingLabels: (...args: unknown[]) => actionsMock.loadMeetingLabels(...args),
  addMeetingLabel: (...args: unknown[]) => actionsMock.addMeetingLabel(...args),
  removeMeetingLabel: (...args: unknown[]) => actionsMock.removeMeetingLabel(...args),
}));

const {
  MeetingLabelsCard,
  clampMeetingLabelsRetryAfterSeconds,
  isStrictMeetingLabelsUserMatch,
  sanitizeMeetingLabelDisplay,
} = await import('../src/screens/meetings/MeetingLabelsCard.tsx');

type CardProps = Parameters<typeof MeetingLabelsCard>[0];

const MOBILE_ROOT = join(import.meta.dirname, '..');
const t = createTranslator('vi');
const SERVER = 'https://api.example.test';
const OTHER_SERVER = 'https://other.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const LABEL_1 = '00000000-0000-4000-8000-000000000801';
const LABEL_2 = '00000000-0000-4000-8000-000000000802';
const LABEL_3 = '00000000-0000-4000-8000-000000000803';

function labelsKey(
  meetingId = MEETING_1,
  userId: string | null = USER_1,
  orgSlug = ORG_A,
  serverUrl = SERVER,
) {
  return ['meetings', 'labels', serverUrl, orgSlug, userId ?? '', meetingId] as const;
}

function makeMeetingListItem(id: string, title: string, labels: string[] = []): MeetingListItem {
  return {
    id,
    title,
    language: 'vi',
    visibility: 'attendees',
    status: 'completed',
    recorderUserId: USER_1,
    startedAt: '2026-12-22T08:00:00.000Z',
    endedAt: '2026-12-22T08:30:00.000Z',
    lengthSeconds: 1800,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: null,
    audioRetentionDate: '2027-01-22',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: null,
    readersCount: 1,
    createdAt: '2026-12-22T07:55:00.000Z',
    updatedAt: '2026-12-22T08:35:00.000Z',
    labels,
  };
}

function makeProps(overrides: Partial<CardProps> = {}): CardProps {
  return {
    meetingId: MEETING_1,
    initialLabels: [],
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'owner',
    isRecorder: true,
    isReadOnly: false,
    isDetailPending: false,
    hasLiveDetail: true,
    onRefreshMeeting: vi.fn(async () => true),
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

function findPressableByA11yLabel(
  node: ReactNode,
  accessibilityLabel: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.Pressable).find(
    (el) => el.props['accessibilityLabel'] === accessibilityLabel,
  );
}

function findTextInput(node: ReactNode): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.TextInput)[0];
}

function findBodyText(node: ReactNode, text: string): boolean {
  return findElementsByType(node, stubComponents.Body).some((el) => el.props['children'] === text);
}

function findAllTextValues(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Text)
    .map((el) => el.props['children'])
    .filter((v): v is string => typeof v === 'string');
}

function findViewWrappingBody(
  node: ReactNode,
  bodyText: string,
): ReactElement<Record<string, unknown>> | undefined {
  let match: ReactElement<Record<string, unknown>> | undefined;
  const visit = (cur: ReactNode, ancestors: Array<ReactElement<Record<string, unknown>>>) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const child of cur) visit(child, ancestors);
      return;
    }
    if (!isValidElement(cur)) return;
    const el = cur as ReactElement<Record<string, unknown>>;
    if ((el.type as unknown) === stubComponents.Body && el.props['children'] === bodyText) {
      for (let i = ancestors.length - 1; i >= 0; i -= 1) {
        const ancestor = ancestors[i];
        if (ancestor && (ancestor.type as unknown) === stubComponents.View) {
          match = ancestor;
          return;
        }
      }
      return;
    }
    const nextAncestors = [...ancestors, el];
    const props = el.props as Record<string, unknown>;
    if ('children' in props) visit(props['children'] as ReactNode, nextAncestors);
  };
  visit(node, []);
  return match;
}

function createCardDriver() {
  let latestProps: CardProps | null = null;
  let latestTree: ReactNode = null;

  function renderOnce(props: CardProps): ReactNode {
    latestProps = props;
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
    const tree = MeetingLabelsCard(props);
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

  function render(props: CardProps): ReactNode {
    let tree = renderOnce(props);
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      tree = renderOnce(props);
    }
    if (safety >= 25) {
      throw new Error('MeetingLabelsCard exceeded render convergence limit');
    }
    return tree;
  }

  function flushDirty(): ReactNode {
    if (!latestProps) {
      throw new Error('Cannot flush before initial render');
    }
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      renderOnce(latestProps);
    }
    return latestTree;
  }

  async function settle(): Promise<ReactNode> {
    for (let round = 0; round < 10; round += 1) {
      for (let tick = 0; tick < 24; tick += 1) {
        await Promise.resolve();
      }
      if (!hookDriver.dirty) break;
      flushDirty();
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
    tree: () => latestTree,
  };
}

function resetHarness() {
  if (queryHarness.qc && typeof queryHarness.qc.clear === 'function') {
    queryHarness.qc.clear();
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

  runtimeHarness.epoch = 1;
  runtimeHarness.sessionState = {
    status: 'active',
    serverUrl: SERVER,
    orgSlug: ORG_A,
  };
  runtimeHarness.boundUserId = USER_1;
  runtimeHarness.listeners.clear();
  runtimeHarness.reportKernelError.mockReset();
  runtimeHarness.clientFor.mockClear();

  alertHarness.calls = [];
  alertHarness.alert.mockClear();

  const qc = new QueryClient();
  const initialLive: MeetingLabelItem[] = [{ id: LABEL_1, label: 'Khách VIP' }];
  qc.setQueryData<MeetingLabelItem[]>(labelsKey(), initialLive);

  queryHarness.qc = qc;
  queryHarness.registered = null;
  queryHarness.state = {
    data: initialLive,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  };

  actionsMock.loadMeetingLabels.mockReset();
  actionsMock.addMeetingLabel.mockReset();
  actionsMock.removeMeetingLabel.mockReset();
}

describe('MeetingLabelsCard pure hardening helpers (#11693)', () => {
  it('enforces strict fail-closed userId matching in isStrictMeetingLabelsUserMatch', () => {
    expect(isStrictMeetingLabelsUserMatch(null, null)).toBe(true);
    expect(isStrictMeetingLabelsUserMatch(undefined, null)).toBe(true);
    expect(isStrictMeetingLabelsUserMatch(USER_1, USER_1)).toBe(true);
    expect(isStrictMeetingLabelsUserMatch(null, USER_1)).toBe(false);
    expect(isStrictMeetingLabelsUserMatch(undefined, USER_1)).toBe(false);
    expect(isStrictMeetingLabelsUserMatch(USER_1, null)).toBe(false);
    expect(isStrictMeetingLabelsUserMatch(USER_1, USER_2)).toBe(false);
    expect(isStrictMeetingLabelsUserMatch('', USER_1)).toBe(false);
  });

  it('clamps only finite positive retryAfterSeconds and rounds up to whole seconds', () => {
    expect(clampMeetingLabelsRetryAfterSeconds(5)).toBe(5);
    expect(clampMeetingLabelsRetryAfterSeconds(0.1)).toBe(1);
    expect(clampMeetingLabelsRetryAfterSeconds(12.2)).toBe(13);
    expect(clampMeetingLabelsRetryAfterSeconds(0)).toBeNull();
    expect(clampMeetingLabelsRetryAfterSeconds(-0)).toBeNull();
    expect(clampMeetingLabelsRetryAfterSeconds(-5)).toBeNull();
    expect(clampMeetingLabelsRetryAfterSeconds(Number.NaN)).toBeNull();
    expect(clampMeetingLabelsRetryAfterSeconds(Number.POSITIVE_INFINITY)).toBeNull();
    expect(clampMeetingLabelsRetryAfterSeconds(Number.NEGATIVE_INFINITY)).toBeNull();
    expect(clampMeetingLabelsRetryAfterSeconds(null)).toBeNull();
    expect(clampMeetingLabelsRetryAfterSeconds(undefined)).toBeNull();
    expect(clampMeetingLabelsRetryAfterSeconds('10')).toBeNull();
  });

  it('sanitizes label text using Hermes-safe routines without dropping Vietnamese diacritics', () => {
    const nfd = 'Họp quý 4'.normalize('NFD');
    expect(sanitizeMeetingLabelDisplay(nfd)).toBe('Họp quý 4');
    expect(
      sanitizeMeetingLabelDisplay(
        `\u202e  Khách\u0007\u200b\u3164\u2800\ufe0f\u{e0041}\ud800\tVIP\udc00  `,
      ),
    ).toBe('Khách VIP');
    expect(sanitizeMeetingLabelDisplay('\u200b\u202e\u3164\u2800\ud800')).toBe('');
    expect(sanitizeMeetingLabelDisplay(null)).toBe('');
    expect(sanitizeMeetingLabelDisplay(undefined)).toBe('');
  });
});

describe('MeetingLabelsCard behavioral hardening (#11693)', () => {
  let activeDriver: ReturnType<typeof createCardDriver> | null = null;

  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    activeDriver?.unmount();
    activeDriver = null;
    if (queryHarness.qc && typeof queryHarness.qc.clear === 'function') {
      queryHarness.qc.clear();
    }
  });

  it('fails closed when boundUserId drops to null, hides stale cached labels at render time, and purges QueryClient cache without touching sibling tenants', async () => {
    const siblingOrgKey = labelsKey(MEETING_1, USER_1, ORG_B, SERVER);
    const siblingUserKey = labelsKey(MEETING_1, USER_2, ORG_A, SERVER);
    queryHarness.qc.setQueryData(siblingOrgKey, [{ id: LABEL_2, label: 'Org B Secret' }]);
    queryHarness.qc.setQueryData(siblingUserKey, [{ id: LABEL_3, label: 'User 2 Secret' }]);
    queryHarness.qc.setQueryData(['meetings', 'list', SERVER, ORG_A, USER_1, ''], {
      pages: [[makeMeetingListItem(MEETING_2, 'M2', ['Họp tuần'])]],
      pageParams: [null],
    });

    const removeQueriesSpy = vi.spyOn(queryHarness.qc, 'removeQueries');
    const driver = createCardDriver();
    activeDriver = driver;
    const props = makeProps({ initialLabels: ['Initial Cached'] });
    let tree = driver.render(props);

    expect(queryHarness.registered?.enabled).toBe(true);
    expect(findAllTextValues(tree)).toContain('Khách VIP');
    expect(findAllTextValues(tree)).toContain('+ Họp tuần');

    // Dropping boundUserId to null while props.userId is concrete MUST fail closed immediately
    runtimeHarness.boundUserId = null;
    runtimeHarness.emitSessionChange();
    tree = driver.flushDirty();

    expect(removeQueriesSpy).toHaveBeenCalledWith({
      queryKey: labelsKey(),
      exact: true,
    });
    expect(queryHarness.qc.getQueryData(labelsKey())).toBeUndefined();
    expect(queryHarness.qc.getQueryData(siblingOrgKey)).toEqual([
      { id: LABEL_2, label: 'Org B Secret' },
    ]);
    expect(queryHarness.qc.getQueryData(siblingUserKey)).toEqual([
      { id: LABEL_3, label: 'User 2 Secret' },
    ]);
    expect(queryHarness.registered?.enabled).toBe(false);
    expect(findAllTextValues(tree)).not.toContain('Khách VIP');
    expect(findAllTextValues(tree)).not.toContain('Initial Cached');
    expect(findAllTextValues(tree)).not.toContain('+ Họp tuần');

    // Direct queryFn execution while boundUserId is null must fail closed before calling loadMeetingLabels
    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    expect(actionsMock.loadMeetingLabels).not.toHaveBeenCalled();

    // Rebinding boundUserId back to USER_1 via session.subscribe recovers live rendering cleanly
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.emitSessionChange();
    tree = driver.flushDirty();
    expect(queryHarness.registered?.enabled).toBe(true);
    expect(findAllTextValues(tree)).toContain('Khách VIP');
  });

  it('purges labelsQueryKey on every invalid session transition and handles mocks without removeQueries', () => {
    const transitions: Array<{ name: string; mutate: () => void }> = [
      {
        name: 'signed-out',
        mutate: () => {
          runtimeHarness.sessionState = { status: 'signed-out', notice: null };
        },
      },
      {
        name: 'locked',
        mutate: () => {
          runtimeHarness.sessionState = { status: 'locked', serverUrl: SERVER };
        },
      },
      {
        name: 'readOnly transition',
        mutate: () => {
          runtimeHarness.sessionState = {
            status: 'active',
            serverUrl: SERVER,
            orgSlug: ORG_A,
            readOnly: true,
          };
        },
      },
      {
        name: 'serverUrl switch',
        mutate: () => {
          runtimeHarness.sessionState = {
            status: 'active',
            serverUrl: OTHER_SERVER,
            orgSlug: ORG_A,
          };
        },
      },
      {
        name: 'orgSlug switch',
        mutate: () => {
          runtimeHarness.sessionState = {
            status: 'active',
            serverUrl: SERVER,
            orgSlug: ORG_B,
          };
        },
      },
      {
        name: 'boundUserId drop to null',
        mutate: () => {
          runtimeHarness.boundUserId = null;
        },
      },
      {
        name: 'boundUserId switch',
        mutate: () => {
          runtimeHarness.boundUserId = USER_2;
        },
      },
      {
        name: 'epoch bump',
        mutate: () => {
          runtimeHarness.epoch += 1;
        },
      },
    ];

    for (const tc of transitions) {
      resetHarness();
      const driver = createCardDriver();
      activeDriver = driver;
      driver.render(makeProps());
      expect(queryHarness.qc.getQueryData(labelsKey()), `${tc.name}: seeded`).toBeDefined();

      tc.mutate();
      runtimeHarness.emitSessionChange();
      driver.flushDirty();

      expect(queryHarness.qc.getQueryData(labelsKey()), `${tc.name}: purged`).toBeUndefined();
      driver.unmount();
      activeDriver = null;
    }

    // Guard when a mock QueryClient omits removeQueries
    resetHarness();
    queryHarness.qc = {
      getQueriesData: () => [],
      getQueryData: () => undefined,
      setQueryData: vi.fn(),
      invalidateQueries: vi.fn(async () => undefined),
    } as unknown as QueryClient;
    const driver = createCardDriver();
    activeDriver = driver;
    driver.render(makeProps());
    runtimeHarness.sessionState = { status: 'signed-out', notice: null };
    expect(() => runtimeHarness.emitSessionChange()).not.toThrow();
  });

  it('purges cache and invokes callbacks on module-disabled, auth, and not-found in query error effect and mutations, while fencing stale sessions', async () => {
    // 1. Query error effect: active session purges cache & fires callbacks
    for (const reason of ['module-disabled', 'auth', 'not-found'] as const) {
      resetHarness();
      const onScopeRevoked = vi.fn();
      const onMeetingNotFound = vi.fn();
      const driver = createCardDriver();
      activeDriver = driver;
      queryHarness.state = {
        ...queryHarness.state,
        isError: true,
        error: Object.assign(new Error(reason), { reason }),
      };

      driver.render(makeProps({ onScopeRevoked, onMeetingNotFound }));

      expect(queryHarness.qc.getQueryData(labelsKey()), `query ${reason}: purged`).toBeUndefined();
      if (reason === 'not-found') {
        expect(onMeetingNotFound).toHaveBeenCalledTimes(1);
        expect(onScopeRevoked).not.toHaveBeenCalled();
      } else {
        expect(onScopeRevoked).toHaveBeenCalledTimes(1);
        expect(onMeetingNotFound).not.toHaveBeenCalled();
      }
      driver.unmount();
      activeDriver = null;
    }

    // 2. Query error effect: mismatched boundUserId (null or USER_2) suppresses callbacks and cache purge
    for (const staleUser of [null, USER_2] as const) {
      resetHarness();
      runtimeHarness.boundUserId = staleUser;
      const onScopeRevoked = vi.fn();
      const onMeetingNotFound = vi.fn();
      const driver = createCardDriver();
      activeDriver = driver;
      queryHarness.state = {
        ...queryHarness.state,
        isError: true,
        error: Object.assign(new Error('auth'), { reason: 'auth' }),
      };

      driver.render(makeProps({ onScopeRevoked, onMeetingNotFound }));
      expect(onScopeRevoked).not.toHaveBeenCalled();
      expect(onMeetingNotFound).not.toHaveBeenCalled();
      expect(queryHarness.qc.getQueryData(labelsKey())).toBeDefined();
      driver.unmount();
      activeDriver = null;
    }

    // 3. handleAddLabel purges cache on module-disabled, auth, and not-found
    for (const reason of ['module-disabled', 'auth', 'not-found'] as const) {
      resetHarness();
      const onScopeRevoked = vi.fn();
      const onMeetingNotFound = vi.fn();
      const driver = createCardDriver();
      activeDriver = driver;
      let tree = driver.render(makeProps({ onScopeRevoked, onMeetingNotFound }));

      actionsMock.addMeetingLabel.mockResolvedValueOnce({ ok: false, reason });
      (findTextInput(tree)!.props['onChangeText'] as (v: string) => void)('Nhãn mới');
      tree = driver.flushDirty();
      (
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.labels.addButton'))!
          .props['onPress'] as () => void
      )();
      await driver.settle();

      expect(queryHarness.qc.getQueryData(labelsKey()), `add ${reason}: purged`).toBeUndefined();
      if (reason === 'not-found') {
        expect(onMeetingNotFound).toHaveBeenCalledTimes(1);
      } else {
        expect(onScopeRevoked).toHaveBeenCalledTimes(1);
      }
      driver.unmount();
      activeDriver = null;
    }

    // 4. handleExecuteRemoveLabel purges cache on module-disabled, auth, and not-found
    for (const reason of ['module-disabled', 'auth', 'not-found'] as const) {
      resetHarness();
      const onScopeRevoked = vi.fn();
      const onMeetingNotFound = vi.fn();
      const driver = createCardDriver();
      activeDriver = driver;
      const tree = driver.render(makeProps({ onScopeRevoked, onMeetingNotFound }));

      actionsMock.removeMeetingLabel.mockResolvedValueOnce({ ok: false, reason });
      const removeA11y = t('meetings.detail.labels.removeA11y', { label: 'Khách VIP' });
      (findPressableByA11yLabel(tree, removeA11y)!.props['onPress'] as () => void)();
      alertHarness.calls[alertHarness.calls.length - 1]!.buttons
        .find((b) => b.style === 'destructive')!
        .onPress!();
      await driver.settle();

      expect(queryHarness.qc.getQueryData(labelsKey()), `remove ${reason}: purged`).toBeUndefined();
      if (reason === 'not-found') {
        expect(onMeetingNotFound).toHaveBeenCalledTimes(1);
      } else {
        expect(onScopeRevoked).toHaveBeenCalledTimes(1);
      }
      driver.unmount();
      activeDriver = null;
    }
  });

  it('fences onKernelError across labelsQuery, handleAddLabel, and handleExecuteRemoveLabel so stale sessions never poison session.reportKernelError', async () => {
    const driver = createCardDriver();
    activeDriver = driver;
    const props = makeProps();
    let tree = driver.render(props);

    // 1. labelsQuery onKernelError: fires when live, suppressed when boundUserId drops or epoch bumps
    const errActive = new Error('auth-active');
    actionsMock.loadMeetingLabels.mockImplementationOnce(
      async (deps: { onKernelError?: (err: unknown) => void }) => {
        deps.onKernelError?.(errActive);
        return { ok: false, reason: 'auth' };
      },
    );
    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('auth');
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
    expect(runtimeHarness.reportKernelError).toHaveBeenLastCalledWith(errActive);

    const errStaleQuery = new Error('auth-stale-query');
    const queryDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
    let capturedQueryOnErr: ((err: unknown) => void) | undefined;
    actionsMock.loadMeetingLabels.mockImplementationOnce(
      async (deps: { onKernelError?: (err: unknown) => void }) => {
        capturedQueryOnErr = deps.onKernelError;
        return queryDeferred.promise;
      },
    );
    const staleQueryPromise = queryHarness.registered!.queryFn({
      signal: new AbortController().signal,
    });
    runtimeHarness.epoch += 1;
    capturedQueryOnErr?.(errStaleQuery);
    queryDeferred.resolve({ ok: false, reason: 'auth' });
    await expect(staleQueryPromise).rejects.toThrow('stale-session');
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    // 2. handleAddLabel onKernelError: suppressed when boundUserId drops to null or scope switches
    const addDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
    let capturedAddOnErr: ((err: unknown) => void) | undefined;
    actionsMock.addMeetingLabel.mockImplementationOnce(
      async (deps: { onKernelError?: (err: unknown) => void }) => {
        capturedAddOnErr = deps.onKernelError;
        return addDeferred.promise;
      },
    );
    (findTextInput(tree)!.props['onChangeText'] as (v: string) => void)('Nhãn thử');
    tree = driver.flushDirty();
    (
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.labels.addButton'))!
        .props['onPress'] as () => void
    )();
    tree = driver.flushDirty();

    runtimeHarness.boundUserId = null;
    capturedAddOnErr?.(new Error('stale-add-auth'));
    addDeferred.resolve({ ok: false, reason: 'auth' });
    await driver.settle();
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    // 3. handleExecuteRemoveLabel onKernelError: suppressed after same-scope return (stale seq)
    runtimeHarness.boundUserId = USER_1;
    tree = driver.render(props);
    const removeDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
    let capturedRemoveOnErr: ((err: unknown) => void) | undefined;
    actionsMock.removeMeetingLabel.mockImplementationOnce(
      async (deps: { onKernelError?: (err: unknown) => void }) => {
        capturedRemoveOnErr = deps.onKernelError;
        return removeDeferred.promise;
      },
    );
    const removeA11y = t('meetings.detail.labels.removeA11y', { label: 'Khách VIP' });
    (findPressableByA11yLabel(tree, removeA11y)!.props['onPress'] as () => void)();
    alertHarness.calls[alertHarness.calls.length - 1]!.buttons
      .find((b) => b.style === 'destructive')!
      .onPress!();
    driver.flushDirty();

    // Switch M1 -> M2 -> M1 (bumps requestSeqRef)
    driver.render(makeProps({ meetingId: MEETING_2 }));
    driver.render(props);

    capturedRemoveOnErr?.(new Error('stale-remove-auth'));
    removeDeferred.resolve({ ok: false, reason: 'auth' });
    await driver.settle();
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
  });

  it('prevents concurrent Retry refetches via retryingRef, guards epoch/scope, and sanitizes retryAfterSeconds', async () => {
    const driver = createCardDriver();
    activeDriver = driver;

    // 1. Rapid double-tap on Retry before re-render calls refetch once; unlocks on settle
    const refetchDeferred = createDeferred<void>();
    const refetch = vi.fn(() => refetchDeferred.promise);
    queryHarness.state = {
      ...queryHarness.state,
      data: undefined,
      isError: true,
      isFetching: false,
      error: Object.assign(new Error('rate-limited'), {
        reason: 'rate-limited',
        retryAfterSeconds: 12.2,
      }),
      refetch,
    };

    let tree = driver.render(makeProps());
    expect(
      findBodyText(tree, t('meetings.detail.error.rateLimitedWait', { seconds: '13' })),
    ).toBe(true);

    const retryBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.labels.retry'),
    );
    expect(retryBtn?.props['busy']).toBe(false);
    expect(retryBtn?.props['disabled']).toBe(false);

    // Double-tap synchronously before flushDirty
    (retryBtn!.props['onPress'] as () => void)();
    (retryBtn!.props['onPress'] as () => void)();
    expect(refetch).toHaveBeenCalledTimes(1);

    tree = driver.flushDirty();
    const retryBtnBusy = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.labels.retry'),
    );
    expect(retryBtnBusy?.props['busy']).toBe(true);
    expect(retryBtnBusy?.props['disabled']).toBe(true);

    refetchDeferred.resolve();
    tree = await driver.settle();
    const retryBtnUnlocked = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.labels.retry'),
    );
    expect(retryBtnUnlocked?.props['busy']).toBe(false);
    expect(retryBtnUnlocked?.props['disabled']).toBe(false);

    // 2. Non-positive or non-finite retryAfterSeconds falls back to generic rateLimited message
    for (const badRetryAfter of [0, -4, Number.NaN, Number.POSITIVE_INFINITY, null] as const) {
      queryHarness.state = {
        ...queryHarness.state,
        error: Object.assign(new Error('rate-limited'), {
          reason: 'rate-limited',
          retryAfterSeconds: badRetryAfter,
        }),
      };
      tree = driver.render(makeProps());
      expect(
        findBodyText(tree, t('meetings.detail.error.rateLimited')),
        `retryAfter=${String(badRetryAfter)}`,
      ).toBe(true);
    }

    // 3. Stale session blocks Retry handler even if invoked directly from an old closure
    const staleRetryBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.labels.retry'),
    );
    runtimeHarness.boundUserId = null;
    (staleRetryBtn!.props['onPress'] as () => void)();
    expect(refetch).toHaveBeenCalledTimes(1);

    // 4. Stale retry completion after scope return (M1 -> M2 -> M1) cannot unlock a newer retry
    runtimeHarness.boundUserId = USER_1;
    const retry1 = createDeferred<void>();
    const retry2 = createDeferred<void>();
    const scopedRefetch = vi
      .fn()
      .mockReturnValueOnce(retry1.promise)
      .mockReturnValueOnce(retry2.promise);
    queryHarness.state = {
      ...queryHarness.state,
      data: undefined,
      isError: true,
      isFetching: false,
      error: new Error('transient-error'),
      refetch: scopedRefetch,
    };
    const propsM1 = makeProps({ meetingId: MEETING_1 });
    const propsM2 = makeProps({ meetingId: MEETING_2 });
    tree = driver.render(propsM1);
    (
      findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.labels.retry'))!
        .props['onPress'] as () => void
    )();
    tree = driver.flushDirty();
    expect(scopedRefetch).toHaveBeenCalledTimes(1);

    // Switch M1 -> M2 -> M1 (resets retryingRef + bumps retrySeqRef) and start retry2
    driver.render(propsM2);
    tree = driver.render(propsM1);
    (
      findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.labels.retry'))!
        .props['onPress'] as () => void
    )();
    tree = driver.flushDirty();
    expect(scopedRefetch).toHaveBeenCalledTimes(2);

    // Resolving stale retry1 must NOT unlock retry2
    retry1.resolve();
    tree = await driver.settle();
    const stillRetrying = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.detail.labels.retry'),
    );
    expect(stillRetrying?.props['busy']).toBe(true);
    expect(stillRetrying?.props['disabled']).toBe(true);
    (stillRetrying!.props['onPress'] as () => void)();
    expect(scopedRefetch).toHaveBeenCalledTimes(2);

    // Resolving retry2 unlocks cleanly
    retry2.resolve();
    tree = await driver.settle();
    expect(
      findButtonByLabel(tree, stubComponents.SecondaryButton, t('meetings.detail.labels.retry'))
        ?.props['busy'],
    ).toBe(false);
  });

  it('preserves emoji variation selectors on quick-pick submit and contract-aligned duplicate checks', async () => {
    const heartPlain = '\u2764 VIP';
    const heartEmoji = '\u2764\ufe0f VIP';
    const liveWithPlainHeart: MeetingLabelItem[] = [{ id: LABEL_1, label: heartPlain }];
    queryHarness.qc.setQueryData(labelsKey(), liveWithPlainHeart);
    queryHarness.qc.setQueryData(['meetings', 'list', SERVER, ORG_A, USER_1, ''], {
      pages: [[makeMeetingListItem(MEETING_2, 'M2', [heartEmoji])]],
      pageParams: [null],
    });
    queryHarness.state = {
      ...queryHarness.state,
      data: liveWithPlainHeart,
    };

    const driver = createCardDriver();
    activeDriver = driver;
    let tree = driver.render(makeProps());

    // Typing heartEmoji when meeting only has heartPlain is NOT a false duplicate per contract labelKey
    (findTextInput(tree)!.props['onChangeText'] as (v: string) => void)(heartEmoji);
    tree = driver.flushDirty();
    expect(
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.labels.addButton'))
        ?.props['disabled'],
    ).toBe(false);
    expect(
      findBodyText(tree, t('meetings.detail.labels.duplicateNotice', { label: heartPlain })),
    ).toBe(false);

    // Tapping quick-pick chip for heartEmoji submits the exact value with U+FE0F intact
    const chip = findPressableByA11yLabel(
      tree,
      t('meetings.detail.labels.quickPickA11y', { label: heartPlain }),
    );
    expect(chip).toBeDefined();
    actionsMock.addMeetingLabel.mockResolvedValueOnce({
      ok: true,
      value: { meetingId: MEETING_1, labelId: LABEL_2, label: heartEmoji, created: true },
    });
    (chip!.props['onPress'] as () => void)();
    await driver.settle();

    expect(actionsMock.addMeetingLabel).toHaveBeenCalledTimes(1);
    expect(actionsMock.addMeetingLabel.mock.calls[0]?.[1]).toMatchObject({
      meetingId: MEETING_1,
      label: heartEmoji,
    });
    expect(queryHarness.qc.getQueryData<MeetingLabelItem[]>(labelsKey())).toEqual([
      { id: LABEL_1, label: heartPlain },
      { id: LABEL_2, label: heartEmoji },
    ]);
  });

  it('sanitizes liveLabels, initialLabels, quick-picks, Alert, feedback toasts, and invisible-only drafts safely', async () => {
    const nfdVip = 'Khách VIP'.normalize('NFD');
    const dirtyLive: MeetingLabelItem[] = [
      { id: LABEL_1, label: `\u202e  ${nfdVip}\u0007\u200b\ud800  ` },
      { id: LABEL_2, label: '\u200b\u3164\u2800\ud800' },
    ];
    queryHarness.qc.setQueryData(labelsKey(), dirtyLive);
    queryHarness.qc.setQueryData(['meetings', 'list', SERVER, ORG_A, USER_1, ''], {
      pages: [
        [
          makeMeetingListItem(MEETING_2, 'M2', [
            'Họp\u3164 tuần',
            'Họp\ufe0f tuần',
            'Họp tuần'.normalize('NFD'),
            '\u3164',
            '\u2800',
          ]),
        ],
      ],
      pageParams: [null],
    });
    queryHarness.state = {
      ...queryHarness.state,
      data: dirtyLive,
    };

    const driver = createCardDriver();
    activeDriver = driver;
    let tree = driver.render(makeProps());

    // Live labels: sanitized to NFC 'Khách VIP', empty-after-sanitization LABEL_2 dropped -> count is 1
    expect(findAllTextValues(tree)).toContain('Khách VIP');
    const badge = findElementsByType(tree, stubComponents.Badge).find(
      (b) => b.props['label'] === t('meetings.detail.labels.count', { count: '1', max: '5' }),
    );
    expect(badge).toBeDefined();

    // Quick-picks deduplicated cleanly to a single sanitized '+ Họp tuần' chip
    const quickPickChips = findElementsByType(tree, stubComponents.Pressable).filter((p) =>
      String(p.props['accessibilityLabel'] ?? '').includes('Họp tuần'),
    );
    expect(quickPickChips).toHaveLength(1);
    expect(quickPickChips[0]?.props['accessibilityLabel']).toBe(
      t('meetings.detail.labels.quickPickA11y', { label: 'Họp tuần' }),
    );

    // Invisible-only drafts behave identically to empty drafts (no error banner, disabled submit, no-op submit)
    for (const invisibleDraft of ['   \u00a0\t ', '\u200b\u202e\ufeff', '\u3164\u2800\ufe0f', '\ud800', '\n\n']) {
      (findTextInput(tree)!.props['onChangeText'] as (v: string) => void)(invisibleDraft);
      tree = driver.flushDirty();
      expect(
        findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.labels.addButton'))
          ?.props['disabled'],
        `invisible draft ${JSON.stringify(invisibleDraft)}: button disabled`,
      ).toBe(true);
      expect(
        findElementsByType(tree, stubComponents.Banner),
        `invisible draft ${JSON.stringify(invisibleDraft)}: no validation banner`,
      ).toHaveLength(0);
      (findTextInput(tree)!.props['onSubmitEditing'] as () => void)();
      expect(actionsMock.addMeetingLabel).not.toHaveBeenCalled();
    }

    // Add mutation returns dirty label from server -> toast text sanitized cleanly
    actionsMock.addMeetingLabel.mockResolvedValueOnce({
      ok: true,
      value: {
        meetingId: MEETING_1,
        labelId: LABEL_3,
        label: '\u202eHọp\u0007 tuần\u200b',
        created: true,
      },
    });
    (quickPickChips[0]!.props['onPress'] as () => void)();
    tree = await driver.settle();
    expect(
      findBodyText(tree, t('meetings.detail.labels.addedSuccess', { label: 'Họp tuần' })),
    ).toBe(true);

    // Remove Alert body and removedSuccess toast use sanitized label text
    const removeA11y = t('meetings.detail.labels.removeA11y', { label: 'Khách VIP' });
    (findPressableByA11yLabel(tree, removeA11y)!.props['onPress'] as () => void)();
    expect(alertHarness.calls[alertHarness.calls.length - 1]?.message).toBe(
      t('meetings.detail.labels.removeConfirmBody', { label: 'Khách VIP' }),
    );
    actionsMock.removeMeetingLabel.mockResolvedValueOnce({
      ok: true,
      value: { meetingId: MEETING_1, labelId: LABEL_1 },
    });
    alertHarness.calls[alertHarness.calls.length - 1]!.buttons
      .find((b) => b.style === 'destructive')!
      .onPress!();
    tree = await driver.settle();
    expect(
      findBodyText(tree, t('meetings.detail.labels.removedSuccess', { label: 'Khách VIP' })),
    ).toBe(true);

    // Offline initialLabels sanitization, deduplication, and empty dropping
    queryHarness.state = { ...queryHarness.state, data: undefined };
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_A,
      readOnly: true,
    };
    tree = driver.render(
      makeProps({
        isReadOnly: true,
        initialLabels: [
          '\u202eKhách\u0007 VIP',
          'khách vip'.normalize('NFD'),
          '\u200b\u3164',
        ],
      }),
    );
    const offlineBadges = findElementsByType(tree, stubComponents.Badge).filter(
      (b) => b.props['label'] === 'Khách VIP',
    );
    expect(offlineBadges).toHaveLength(1);
  });

  it('wraps load-error, validation-error, and feedback Banners in accessible alert/polite live regions', async () => {
    const driver = createCardDriver();
    activeDriver = driver;

    // 1. Load-error banner wrapper
    queryHarness.state = {
      ...queryHarness.state,
      data: undefined,
      isError: true,
      error: new Error('unexpected-load-failure'),
    };
    let tree = driver.render(makeProps());
    const loadErrView = findViewWrappingBody(tree, t('meetings.detail.labels.loadError'));
    expect(loadErrView?.props['accessibilityRole']).toBe('alert');
    expect(loadErrView?.props['accessibilityLiveRegion']).toBe('polite');

    // 2. Validation-error banner wrapper (visible text with embedded control char)
    queryHarness.state = {
      ...queryHarness.state,
      data: [{ id: LABEL_1, label: 'Khách VIP' }],
      isError: false,
      error: null,
    };
    tree = driver.render(makeProps());
    (findTextInput(tree)!.props['onChangeText'] as (v: string) => void)('Khách\u200bVIP');
    tree = driver.flushDirty();
    const controlMsg = t('meetings.detail.labels.problem.control', { max: '40' });
    const validationView = findViewWrappingBody(tree, controlMsg);
    expect(validationView?.props['accessibilityRole']).toBe('alert');
    expect(validationView?.props['accessibilityLiveRegion']).toBe('polite');

    // 3. Info feedback banner wrapper (polite live region, not alert)
    actionsMock.addMeetingLabel.mockResolvedValueOnce({
      ok: true,
      value: { meetingId: MEETING_1, labelId: LABEL_2, label: 'Họp tuần', created: true },
    });
    (findTextInput(tree)!.props['onChangeText'] as (v: string) => void)('Họp tuần');
    tree = driver.flushDirty();
    (
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.labels.addButton'))!
        .props['onPress'] as () => void
    )();
    tree = await driver.settle();
    const infoMsg = t('meetings.detail.labels.addedSuccess', { label: 'Họp tuần' });
    const infoView = findViewWrappingBody(tree, infoMsg);
    expect(infoView?.props['accessibilityRole']).toBeUndefined();
    expect(infoView?.props['accessibilityLiveRegion']).toBe('polite');

    // 4. Danger feedback banner wrapper (alert + polite live region)
    actionsMock.addMeetingLabel.mockResolvedValueOnce({
      ok: false,
      reason: 'rate-limited',
      retryAfterSeconds: 9.1,
    });
    (findTextInput(tree)!.props['onChangeText'] as (v: string) => void)('Nhãn lỗi');
    tree = driver.flushDirty();
    (
      findButtonByLabel(tree, stubComponents.PrimaryButton, t('meetings.detail.labels.addButton'))!
        .props['onPress'] as () => void
    )();
    tree = await driver.settle();
    const dangerMsg = t('meetings.detail.error.rateLimitedWait', { seconds: '10' });
    const dangerView = findViewWrappingBody(tree, dangerMsg);
    expect(dangerView?.props['accessibilityRole']).toBe('alert');
    expect(dangerView?.props['accessibilityLiveRegion']).toBe('polite');
  });

  it('preserves static Hermes regex, SPDX, no-em-dash, no-contract, and Vy-only hygiene on MeetingLabelsCard.tsx', () => {
    const src = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingLabelsCard.tsx'),
      'utf8',
    );
    const forbiddenRegexTokens = [
      `\\${'p'}{`,
      `\\${'P'}{`,
      `(?<${'='}`,
      `(?<${'!'}`,
    ] as const;
    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');

    expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    for (const token of forbiddenRegexTokens) {
      expect(src, `must not contain ${token}`).not.toContain(token);
    }
    expect(src).not.toMatch(/[\u2013\u2014]/);
    expect(src).not.toContain(forbiddenContract);
    expect(src).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
    expect(src).not.toMatch(/Hỏi (Ly|Uy|Dy|My|Ty)/);
  });
});
