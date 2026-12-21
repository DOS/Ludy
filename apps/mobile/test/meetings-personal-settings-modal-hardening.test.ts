// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for Mobile MeetingsPersonalSettingsModal (#10917):
// (1) Strict non-empty userId binding and fail-closed session checks (never bound === null),
// (2) Fenced onKernelError across all 6 RPC sites (3 queries + 3 mutations),
// (3) Synchronous Retry ref locks, openingWeb close guard, and full revocation/close reset,
// (4) External calendar displayName sanitization and clamped digest minute/timeZone,
// (5) Live-region/alert a11y banners, honest Morning/Weekly loading & offline states,
//     and radiogroup roles on Morning/Weekly preset rows.

import type { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import type { ServerPolicy } from '../src/config.ts';
import { createTranslator } from '../src/i18n.ts';
import {
  DEFAULT_NOTICE_TIME_ZONE,
  DIGEST_MINUTE_MAX,
  DIGEST_MINUTE_MIN,
  MORNING_DEFAULT_MINUTE,
  WEEKLY_DEFAULT_MINUTE,
  type CalendarConnectionItem,
  type MorningNoticeState,
  type WeeklyNoticeState,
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

type QueryKind = 'calendar-connections' | 'morning-notice' | 'weekly-notice';

interface MockQueryState {
  data: unknown;
  isPending: boolean;
  isError: boolean;
  isFetching: boolean;
  error: (Error & { reason?: string }) | null;
  refetch: ReturnType<typeof vi.fn>;
}

interface RegisteredQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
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
    serverPolicy: { kind: 'custom' } as ServerPolicy,
    listeners,
    clearScope: vi.fn(async (_scope: unknown) => undefined),
    reportKernelError: vi.fn(),
    emitSessionChange() {
      for (const listener of Array.from(listeners)) {
        listener();
      }
    },
  };
});

const browserMock = vi.hoisted(() => ({
  openWeb: vi.fn(),
}));

const actionsMock = vi.hoisted(() => ({
  loadCalendarConnections: vi.fn(),
  loadMorningNotice: vi.fn(),
  loadWeeklyNotice: vi.fn(),
  setCalendarReadEvents: vi.fn(),
  setMorningNotice: vi.fn(),
  setWeeklyNotice: vi.fn(),
}));

const queryHarness = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  registered: new Map<QueryKind, RegisteredQuery>(),
  states: {
    'calendar-connections': {
      data: undefined,
      isPending: false,
      isError: false,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    },
    'morning-notice': {
      data: undefined,
      isPending: false,
      isError: false,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    },
    'weekly-notice': {
      data: undefined,
      isPending: false,
      isError: false,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    },
  } as Record<QueryKind, MockQueryState>,
}));

const stubComponents = vi.hoisted(() => {
  const Modal = (props: Record<string, unknown>) => props;
  const View = (props: Record<string, unknown>) => props;
  const ScrollView = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const ActivityIndicator = (props: Record<string, unknown>) => props;
  const Badge = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const CheckboxRow = (props: Record<string, unknown>) => props;
  const ChoiceChip = (props: Record<string, unknown>) => props;
  const LinkButton = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const SectionHeading = (props: Record<string, unknown>) => props;
  const Title = (props: Record<string, unknown>) => props;
  return {
    Modal,
    View,
    ScrollView,
    Text,
    ActivityIndicator,
    Badge,
    Banner,
    Body,
    CheckboxRow,
    ChoiceChip,
    LinkButton,
    SecondaryButton,
    SectionHeading,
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
  return {
    ...actual,
    useQueryClient: () => queryHarness.qc,
    useQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
    }) => {
      const kind = options.queryKey[1] as QueryKind;
      queryHarness.registered.set(kind, {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
      });
      return queryHarness.states[kind];
    },
  };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
  Modal: stubComponents.Modal,
  ScrollView: stubComponents.ScrollView,
  Text: stubComponents.Text,
  View: stubComponents.View,
}));

vi.mock('../src/platform/browser.ts', () => ({
  externalBrowser: {
    openWeb: (...args: unknown[]) => browserMock.openWeb(...args),
  },
}));

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator: makeTranslator } = await import('../src/i18n.ts');
  const translate = makeTranslator('vi');
  return {
    clientFor: () => ({}),
    meetingsCache: {
      epoch: () => runtimeHarness.epoch,
      clearScope: (scope: unknown) => runtimeHarness.clearScope(scope),
    },
    get SERVER_POLICY() {
      return runtimeHarness.serverPolicy;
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
  CheckboxRow: stubComponents.CheckboxRow,
  ChoiceChip: stubComponents.ChoiceChip,
  LinkButton: stubComponents.LinkButton,
  SecondaryButton: stubComponents.SecondaryButton,
  SectionHeading: stubComponents.SectionHeading,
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
  loadCalendarConnections: (...args: unknown[]) => actionsMock.loadCalendarConnections(...args),
  loadMorningNotice: (...args: unknown[]) => actionsMock.loadMorningNotice(...args),
  loadWeeklyNotice: (...args: unknown[]) => actionsMock.loadWeeklyNotice(...args),
  setCalendarReadEvents: (...args: unknown[]) => actionsMock.setCalendarReadEvents(...args),
  setMorningNotice: (...args: unknown[]) => actionsMock.setMorningNotice(...args),
  setWeeklyNotice: (...args: unknown[]) => actionsMock.setWeeklyNotice(...args),
}));

const { QueryClient: RealQueryClient } = await import('@tanstack/react-query');
const {
  clampPersonalDigestMinute,
  MAX_CALENDAR_DISPLAY_NAME_LENGTH,
  MeetingsPersonalSettingsModal,
  sanitizeCalendarDisplayName,
  sanitizeNoticeTimeZone,
} = await import('../src/screens/meetings/MeetingsPersonalSettingsModal.tsx');

type ModalProps = Parameters<typeof MeetingsPersonalSettingsModal>[0];

const MOBILE_ROOT = join(import.meta.dirname, '..');
const t = createTranslator('vi');
const SERVER = 'https://api.example.test';
const OTHER_SERVER = 'https://other.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const CONN_1 = '00000000-0000-4000-8000-000000000401';

function makeConnection(overrides: Partial<CalendarConnectionItem> = {}): CalendarConnectionItem {
  return {
    id: CONN_1,
    provider: 'google',
    displayName: 'owner@example.test',
    status: 'active',
    statusReason: null,
    lastSyncedAt: '2026-12-18T01:00:00.000Z',
    writeBack: false,
    canWriteBack: true,
    writeBackTodos: false,
    todoWriteBackTitles: false,
    readEvents: false,
    canReadEvents: true,
    connectedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeMorningState(overrides: Partial<MorningNoticeState> = {}): MorningNoticeState {
  return {
    enabled: false,
    minute: 420,
    timeZone: 'Asia/Ho_Chi_Minh',
    language: 'vi',
    content: 'count',
    vyLines: false,
    ...overrides,
  };
}

function makeWeeklyState(overrides: Partial<WeeklyNoticeState> = {}): WeeklyNoticeState {
  return {
    enabled: false,
    minute: 480,
    timeZone: 'Asia/Ho_Chi_Minh',
    language: 'vi',
    ...overrides,
  };
}

function makeProps(overrides: Partial<ModalProps> = {}): ModalProps {
  return {
    visible: true,
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'owner',
    locale: 'vi',
    isReadOnly: false,
    onClose: vi.fn(),
    onScopeRevoked: vi.fn(),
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

function findByLabel(
  node: ReactNode,
  component: unknown,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, component).find((el) => el.props['label'] === label);
}

function requireByLabel(
  node: ReactNode,
  component: unknown,
  label: string,
): ReactElement<Record<string, unknown>> {
  const found = findByLabel(node, component, label);
  if (!found) {
    throw new Error(`Expected element with label "${label}"`);
  }
  return found;
}

function collectText(node: ReactNode): string[] {
  const out: string[] = [];
  const visit = (cur: ReactNode) => {
    if (typeof cur === 'string') {
      out.push(cur);
      return;
    }
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const child of cur) visit(child);
      return;
    }
    if (!isValidElement(cur)) return;
    const props = cur.props as Record<string, unknown>;
    if ('children' in props) visit(props['children'] as ReactNode);
  };
  visit(node);
  return out;
}

function runRegisteredQuery(kind: QueryKind, signal?: AbortSignal): Promise<unknown> {
  const entry = queryHarness.registered.get(kind);
  if (!entry) {
    throw new Error(`Query ${kind} was not registered`);
  }
  return entry.queryFn({ signal: signal ?? new AbortController().signal });
}

function createModalDriver() {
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
    const tree = MeetingsPersonalSettingsModal(props) as ReactElement<Record<string, unknown>>;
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
      throw new Error('MeetingsPersonalSettingsModal exceeded render convergence limit');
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

describe('MeetingsPersonalSettingsModal hardening (#10917)', () => {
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
    runtimeHarness.serverPolicy = { kind: 'custom' };
    runtimeHarness.listeners.clear();
    runtimeHarness.clearScope.mockReset();
    runtimeHarness.clearScope.mockResolvedValue(undefined);
    runtimeHarness.reportKernelError.mockReset();

    browserMock.openWeb.mockReset();
    actionsMock.loadCalendarConnections.mockReset();
    actionsMock.loadMorningNotice.mockReset();
    actionsMock.loadWeeklyNotice.mockReset();
    actionsMock.setCalendarReadEvents.mockReset();
    actionsMock.setMorningNotice.mockReset();
    actionsMock.setWeeklyNotice.mockReset();

    queryHarness.qc = new RealQueryClient();
    queryHarness.registered.clear();
    queryHarness.states['calendar-connections'] = {
      data: [makeConnection()],
      isPending: false,
      isError: false,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    };
    queryHarness.states['morning-notice'] = {
      data: makeMorningState(),
      isPending: false,
      isError: false,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    };
    queryHarness.states['weekly-notice'] = {
      data: makeWeeklyState(),
      isPending: false,
      isError: false,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    };
  });

  afterEach(() => {
    activeDriver?.unmount();
    activeDriver = null;
    queryHarness.qc.clear();
  });

  describe('Requirement 1: Strict non-empty user binding and fail-closed session checks', () => {
    it('disables all 3 queries and rejects queryFn fail-closed when userId is null, empty, or whitespace', async () => {
      for (const badUserId of [null, '', '   ']) {
        const driver = createModalDriver();
        activeDriver = driver;
        driver.render(makeProps({ userId: badUserId }));

        for (const kind of ['calendar-connections', 'morning-notice', 'weekly-notice'] as const) {
          expect(queryHarness.registered.get(kind)?.enabled).toBe(false);
          await expect(runRegisteredQuery(kind)).rejects.toThrow('stale-session');
        }
        driver.unmount();
        activeDriver = null;
      }

      expect(actionsMock.loadCalendarConnections).not.toHaveBeenCalled();
      expect(actionsMock.loadMorningNotice).not.toHaveBeenCalled();
      expect(actionsMock.loadWeeklyNotice).not.toHaveBeenCalled();
    });

    it('never fails open when session.boundUserId() is null or mismatched across queries, mutations, and retries', async () => {
      for (const badBound of [null, USER_2]) {
        runtimeHarness.boundUserId = badBound;
        const driver = createModalDriver();
        activeDriver = driver;
        const tree = driver.render(makeProps({ userId: USER_1 }));

        for (const kind of ['calendar-connections', 'morning-notice', 'weekly-notice'] as const) {
          expect(queryHarness.registered.get(kind)?.enabled).toBe(false);
          await expect(runRegisteredQuery(kind)).rejects.toThrow('stale-session');
        }

        // Mutations fail closed without invoking any RPC
        const calCheckbox = requireByLabel(
          tree,
          stubComponents.CheckboxRow,
          t('meetings.settings.calendar.readEventsToggle'),
        );
        const morningCheckbox = requireByLabel(
          tree,
          stubComponents.CheckboxRow,
          t('meetings.settings.morning.enableLabel'),
        );
        const weeklyCheckbox = requireByLabel(
          tree,
          stubComponents.CheckboxRow,
          t('meetings.settings.weekly.enableLabel'),
        );
        (calCheckbox.props['onToggle'] as () => void)();
        (morningCheckbox.props['onToggle'] as () => void)();
        (weeklyCheckbox.props['onToggle'] as () => void)();

        // Retries also fail closed when boundUserId is null/mismatched
        queryHarness.states['calendar-connections'].isError = true;
        queryHarness.states['morning-notice'].isError = true;
        queryHarness.states['weekly-notice'].isError = true;
        const errTree = driver.render(makeProps({ userId: USER_1 }));
        const retries = findElementsByType(errTree, stubComponents.SecondaryButton).filter(
          (el) => el.props['label'] === t('meetings.today.retry'),
        );
        expect(retries).toHaveLength(3);
        for (const btn of retries) {
          (btn.props['onPress'] as () => void)();
        }

        driver.unmount();
        activeDriver = null;
        queryHarness.states['calendar-connections'].isError = false;
        queryHarness.states['morning-notice'].isError = false;
        queryHarness.states['weekly-notice'].isError = false;
      }

      expect(actionsMock.loadCalendarConnections).not.toHaveBeenCalled();
      expect(actionsMock.loadMorningNotice).not.toHaveBeenCalled();
      expect(actionsMock.loadWeeklyNotice).not.toHaveBeenCalled();
      expect(actionsMock.setCalendarReadEvents).not.toHaveBeenCalled();
      expect(actionsMock.setMorningNotice).not.toHaveBeenCalled();
      expect(actionsMock.setWeeklyNotice).not.toHaveBeenCalled();
      expect(queryHarness.states['calendar-connections'].refetch).not.toHaveBeenCalled();
      expect(queryHarness.states['morning-notice'].refetch).not.toHaveBeenCalled();
      expect(queryHarness.states['weekly-notice'].refetch).not.toHaveBeenCalled();
    });

    it('closes modal, removes personal settings queries, and resets transient state when session.boundUserId() transitions to null', async () => {
      const onClose = vi.fn();
      const calKey = ['meetings', 'calendar-connections', SERVER, ORG_A, USER_1] as const;
      const morningKey = ['meetings', 'morning-notice', SERVER, ORG_A, USER_1] as const;
      const weeklyKey = ['meetings', 'weekly-notice', SERVER, ORG_A, USER_1] as const;
      const otherOrgKey = ['meetings', 'morning-notice', SERVER, ORG_B, USER_1] as const;
      queryHarness.qc.setQueryData(calKey, [makeConnection()]);
      queryHarness.qc.setQueryData(morningKey, makeMorningState());
      queryHarness.qc.setQueryData(weeklyKey, makeWeeklyState());
      queryHarness.qc.setQueryData(otherOrgKey, makeMorningState());

      const driver = createModalDriver();
      activeDriver = driver;
      driver.render(makeProps({ onClose }));

      // Going read-only on same tenant/epoch must NOT close or wipe cached queries
      runtimeHarness.sessionState = {
        status: 'active',
        serverUrl: SERVER,
        orgSlug: ORG_A,
        readOnly: true,
      };
      runtimeHarness.emitSessionChange();
      expect(onClose).not.toHaveBeenCalled();
      expect(queryHarness.qc.getQueryData(morningKey)).toBeDefined();

      // Transitioning boundUserId to null MUST fail closed, remove tenant queries, and close
      runtimeHarness.sessionState = {
        status: 'active',
        serverUrl: SERVER,
        orgSlug: ORG_A,
      };
      runtimeHarness.boundUserId = null;
      runtimeHarness.emitSessionChange();

      expect(onClose).toHaveBeenCalledTimes(1);
      expect(queryHarness.qc.getQueryData(calKey)).toBeUndefined();
      expect(queryHarness.qc.getQueryData(morningKey)).toBeUndefined();
      expect(queryHarness.qc.getQueryData(weeklyKey)).toBeUndefined();
      expect(queryHarness.qc.getQueryData(otherOrgKey)).toBeDefined();
    });
  });

  describe('Requirement 2: Fenced onKernelError across all 6 RPC sites', () => {
    it('forwards onKernelError when active and suppresses late calls after abort, unmount, scope switch, epoch bump, or unbound user across all 3 queries', async () => {
      const queryDefs: Array<{
        kind: QueryKind;
        mock: ReturnType<typeof vi.fn>;
        value: unknown;
      }> = [
        {
          kind: 'calendar-connections',
          mock: actionsMock.loadCalendarConnections,
          value: [makeConnection()],
        },
        {
          kind: 'morning-notice',
          mock: actionsMock.loadMorningNotice,
          value: makeMorningState(),
        },
        {
          kind: 'weekly-notice',
          mock: actionsMock.loadWeeklyNotice,
          value: makeWeeklyState(),
        },
      ];

      for (const def of queryDefs) {
        runtimeHarness.reportKernelError.mockReset();
        runtimeHarness.epoch = 1;
        runtimeHarness.boundUserId = USER_1;
        runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };

        const driver = createModalDriver();
        activeDriver = driver;
        const baseProps = makeProps();
        driver.render(baseProps);

        // 1. Active session forwards onKernelError
        const activeErr = Object.assign(new Error('401 active'), { status: 401 });
        def.mock.mockImplementationOnce(
          async (ctx: { onKernelError?: (err: unknown) => void }) => {
            expect(ctx.onKernelError).toBeDefined();
            ctx.onKernelError?.(activeErr);
            return { ok: true, value: def.value };
          },
        );
        await runRegisteredQuery(def.kind);
        expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
        expect(runtimeHarness.reportKernelError).toHaveBeenCalledWith(activeErr);

        // 2. Aborted signal suppresses onKernelError
        const ac = new AbortController();
        const deferredAbort = createDeferred<{ ok: true; value: unknown }>();
        let capturedAbortCb: ((err: unknown) => void) | undefined;
        def.mock.mockImplementationOnce((ctx: { onKernelError?: (err: unknown) => void }) => {
          capturedAbortCb = ctx.onKernelError;
          return deferredAbort.promise;
        });
        const pAbort = runRegisteredQuery(def.kind, ac.signal);
        expect(capturedAbortCb).toBeDefined();
        ac.abort();
        capturedAbortCb?.(new Error('late after abort'));
        deferredAbort.resolve({ ok: true, value: def.value });
        await Promise.allSettled([pAbort]);
        expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

        // 3. Epoch change suppresses onKernelError
        const deferredEpoch = createDeferred<{ ok: true; value: unknown }>();
        let capturedEpochCb: ((err: unknown) => void) | undefined;
        def.mock.mockImplementationOnce((ctx: { onKernelError?: (err: unknown) => void }) => {
          capturedEpochCb = ctx.onKernelError;
          return deferredEpoch.promise;
        });
        const pEpoch = runRegisteredQuery(def.kind);
        expect(capturedEpochCb).toBeDefined();
        runtimeHarness.epoch += 1;
        capturedEpochCb?.(new Error('late after epoch'));
        deferredEpoch.resolve({ ok: true, value: def.value });
        await Promise.allSettled([pEpoch]);
        expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

        // 4. Unbound user (boundUserId -> null) suppresses onKernelError
        const deferredUnbound = createDeferred<{ ok: true; value: unknown }>();
        let capturedUnboundCb: ((err: unknown) => void) | undefined;
        def.mock.mockImplementationOnce((ctx: { onKernelError?: (err: unknown) => void }) => {
          capturedUnboundCb = ctx.onKernelError;
          return deferredUnbound.promise;
        });
        const pUnbound = runRegisteredQuery(def.kind);
        expect(capturedUnboundCb).toBeDefined();
        runtimeHarness.boundUserId = null;
        capturedUnboundCb?.(new Error('late after unbind'));
        deferredUnbound.resolve({ ok: true, value: def.value });
        await Promise.allSettled([pUnbound]);
        expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
        runtimeHarness.boundUserId = USER_1;

        // 5. Scope switch suppresses onKernelError
        const deferredScope = createDeferred<{ ok: true; value: unknown }>();
        let capturedScopeCb: ((err: unknown) => void) | undefined;
        def.mock.mockImplementationOnce((ctx: { onKernelError?: (err: unknown) => void }) => {
          capturedScopeCb = ctx.onKernelError;
          return deferredScope.promise;
        });
        const pScope = runRegisteredQuery(def.kind);
        expect(capturedScopeCb).toBeDefined();
        runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
        driver.render({ ...baseProps, orgSlug: ORG_B });
        capturedScopeCb?.(new Error('late after org switch'));
        deferredScope.resolve({ ok: true, value: def.value });
        await Promise.allSettled([pScope]);
        expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

        // 6. Unmount suppresses onKernelError
        const deferredUnmount = createDeferred<{ ok: true; value: unknown }>();
        let capturedUnmountCb: ((err: unknown) => void) | undefined;
        def.mock.mockImplementationOnce((ctx: { onKernelError?: (err: unknown) => void }) => {
          capturedUnmountCb = ctx.onKernelError;
          return deferredUnmount.promise;
        });
        const pUnmount = runRegisteredQuery(def.kind);
        expect(capturedUnmountCb).toBeDefined();
        driver.unmount();
        activeDriver = null;
        capturedUnmountCb?.(new Error('late after unmount'));
        deferredUnmount.resolve({ ok: true, value: def.value });
        await Promise.allSettled([pUnmount]);
        expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
      }
    });

    it('forwards onKernelError when active and fences late calls across all 3 mutations (calendar, morning, weekly)', async () => {
      const mutationDefs = [
        {
          label: t('meetings.settings.calendar.readEventsToggle'),
          mock: actionsMock.setCalendarReadEvents,
          okValue: { connectionId: CONN_1, readEvents: true },
        },
        {
          label: t('meetings.settings.morning.enableLabel'),
          mock: actionsMock.setMorningNotice,
          okValue: makeMorningState({ enabled: true }),
        },
        {
          label: t('meetings.settings.weekly.enableLabel'),
          mock: actionsMock.setWeeklyNotice,
          okValue: makeWeeklyState({ enabled: true }),
        },
      ];

      for (const def of mutationDefs) {
        runtimeHarness.reportKernelError.mockReset();
        runtimeHarness.epoch = 1;
        runtimeHarness.boundUserId = USER_1;
        runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };

        const driver = createModalDriver();
        activeDriver = driver;
        const baseProps = makeProps();
        let tree = driver.render(baseProps);

        // 1. Active mutation forwards onKernelError
        const activeErr = Object.assign(new Error('401 mutation'), { status: 401 });
        def.mock.mockImplementationOnce(
          async (ctx: { onKernelError?: (err: unknown) => void }) => {
            expect(ctx.onKernelError).toBeDefined();
            ctx.onKernelError?.(activeErr);
            return { ok: true, value: def.okValue };
          },
        );
        const cb1 = requireByLabel(tree, stubComponents.CheckboxRow, def.label);
        (cb1.props['onToggle'] as () => void)();
        tree = await driver.settle();
        expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
        expect(runtimeHarness.reportKernelError).toHaveBeenCalledWith(activeErr);

        // 2. Epoch bump fences late onKernelError
        const dEpoch = createDeferred<{ ok: true; value: unknown }>();
        let epochCb: ((err: unknown) => void) | undefined;
        def.mock.mockImplementationOnce((ctx: { onKernelError?: (err: unknown) => void }) => {
          epochCb = ctx.onKernelError;
          return dEpoch.promise;
        });
        const cb2 = requireByLabel(tree, stubComponents.CheckboxRow, def.label);
        (cb2.props['onToggle'] as () => void)();
        expect(epochCb).toBeDefined();
        runtimeHarness.epoch += 1;
        epochCb?.(new Error('stale epoch mutation error'));
        dEpoch.resolve({ ok: true, value: def.okValue });
        tree = await driver.settle();
        expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

        // 3. Unbound user (boundUserId -> null) fences late onKernelError
        const dUnbound = createDeferred<{ ok: true; value: unknown }>();
        let unboundCb: ((err: unknown) => void) | undefined;
        def.mock.mockImplementationOnce((ctx: { onKernelError?: (err: unknown) => void }) => {
          unboundCb = ctx.onKernelError;
          return dUnbound.promise;
        });
        const cbUnbound = requireByLabel(tree, stubComponents.CheckboxRow, def.label);
        (cbUnbound.props['onToggle'] as () => void)();
        expect(unboundCb).toBeDefined();
        runtimeHarness.boundUserId = null;
        unboundCb?.(new Error('stale unbound mutation error'));
        dUnbound.resolve({ ok: true, value: def.okValue });
        tree = await driver.settle();
        expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
        runtimeHarness.boundUserId = USER_1;

        // 4. Scope switch fences late onKernelError
        const dScope = createDeferred<{ ok: true; value: unknown }>();
        let scopeCb: ((err: unknown) => void) | undefined;
        def.mock.mockImplementationOnce((ctx: { onKernelError?: (err: unknown) => void }) => {
          scopeCb = ctx.onKernelError;
          return dScope.promise;
        });
        const cb3 = requireByLabel(tree, stubComponents.CheckboxRow, def.label);
        (cb3.props['onToggle'] as () => void)();
        expect(scopeCb).toBeDefined();
        runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
        tree = driver.render({ ...baseProps, orgSlug: ORG_B });
        scopeCb?.(new Error('stale scope mutation error'));
        dScope.resolve({ ok: true, value: def.okValue });
        tree = await driver.settle();
        expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

        // 5. Unmount fences late onKernelError
        const dUnmount = createDeferred<{ ok: true; value: unknown }>();
        let unmountCb: ((err: unknown) => void) | undefined;
        def.mock.mockImplementationOnce((ctx: { onKernelError?: (err: unknown) => void }) => {
          unmountCb = ctx.onKernelError;
          return dUnmount.promise;
        });
        const cb4 = requireByLabel(tree, stubComponents.CheckboxRow, def.label);
        (cb4.props['onToggle'] as () => void)();
        expect(unmountCb).toBeDefined();
        driver.unmount();
        activeDriver = null;
        unmountCb?.(new Error('stale unmount mutation error'));
        dUnmount.resolve({ ok: true, value: def.okValue });
        await Promise.resolve();
        expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
      }
    });
  });

  describe('Requirement 3: Synchronous retry locks, openingWeb close guard, and full revocation/close reset', () => {
    it('blocks rapid synchronous double-taps on all 3 Retry buttons until refetch settles and catches rejected refetches', async () => {
      const calDef1 = createDeferred<unknown>();
      const morningDef1 = createDeferred<unknown>();
      const weeklyDef1 = createDeferred<unknown>();

      const calRefetch = vi.fn().mockReturnValueOnce(calDef1.promise).mockResolvedValueOnce({});
      const morningRefetch = vi
        .fn()
        .mockReturnValueOnce(morningDef1.promise)
        .mockResolvedValueOnce({});
      const weeklyRefetch = vi
        .fn()
        .mockReturnValueOnce(weeklyDef1.promise)
        .mockResolvedValueOnce({});

      queryHarness.states['calendar-connections'] = {
        data: undefined,
        isPending: false,
        isError: true,
        isFetching: false,
        error: Object.assign(new Error('network'), { reason: 'network' }),
        refetch: calRefetch,
      };
      queryHarness.states['morning-notice'] = {
        data: undefined,
        isPending: false,
        isError: true,
        isFetching: false,
        error: Object.assign(new Error('network'), { reason: 'network' }),
        refetch: morningRefetch,
      };
      queryHarness.states['weekly-notice'] = {
        data: undefined,
        isPending: false,
        isError: true,
        isFetching: false,
        error: Object.assign(new Error('network'), { reason: 'network' }),
        refetch: weeklyRefetch,
      };

      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);

      try {
        const driver = createModalDriver();
        activeDriver = driver;
        const tree = driver.render(makeProps());

        const retryBtns = findElementsByType(tree, stubComponents.SecondaryButton).filter(
          (el) => el.props['label'] === t('meetings.today.retry'),
        );
        expect(retryBtns).toHaveLength(3);

        // Synchronous triple-tap on each Retry button before React re-renders isFetching
        for (const btn of retryBtns) {
          const onPress = btn.props['onPress'] as () => void;
          onPress();
          onPress();
          onPress();
        }

        expect(calRefetch).toHaveBeenCalledTimes(1);
        expect(morningRefetch).toHaveBeenCalledTimes(1);
        expect(weeklyRefetch).toHaveBeenCalledTimes(1);

        // Settle (including one rejection) and verify locks release cleanly
        calDef1.resolve({});
        morningDef1.reject(new Error('refetch rejected'));
        weeklyDef1.resolve({});
        await driver.settle();

        for (const btn of retryBtns) {
          (btn.props['onPress'] as () => void)();
        }
        expect(calRefetch).toHaveBeenCalledTimes(2);
        expect(morningRefetch).toHaveBeenCalledTimes(2);
        expect(weeklyRefetch).toHaveBeenCalledTimes(2);
        await driver.settle();
        expect(unhandled).toHaveLength(0);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('blocks handleRequestClose and disables Close button while openingWebRef is active, then unlocks on settle', async () => {
      queryHarness.states['calendar-connections'].data = [];
      const webDeferred = createDeferred<boolean>();
      browserMock.openWeb.mockReturnValueOnce(webDeferred.promise);

      const onClose = vi.fn();
      const driver = createModalDriver();
      activeDriver = driver;
      let tree = driver.render(makeProps({ onClose }));

      const openBtn = requireByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.settings.calendar.openWeb'),
      );
      (openBtn.props['onPress'] as () => void)();

      // Synchronous close attempt before React flushes openingWeb state
      (tree.props['onRequestClose'] as () => void)();
      expect(onClose).not.toHaveBeenCalled();

      // Post-flush: header Close button is disabled and onRequestClose remains blocked
      tree = driver.flushDirty();
      const closeBtnBusy = requireByLabel(
        tree,
        stubComponents.LinkButton,
        t('meetings.settings.close'),
      );
      expect(closeBtnBusy.props['disabled']).toBe(true);
      (closeBtnBusy.props['onPress'] as () => void)();
      (tree.props['onRequestClose'] as () => void)();
      expect(onClose).not.toHaveBeenCalled();

      // After browser launch resolves, close re-enables and invokes onClose
      webDeferred.resolve(true);
      tree = await driver.settle();
      const closeBtnIdle = requireByLabel(
        tree,
        stubComponents.LinkButton,
        t('meetings.settings.close'),
      );
      expect(closeBtnIdle.props['disabled']).toBe(false);
      (closeBtnIdle.props['onPress'] as () => void)();
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('resets useFallbackTimeZone and all local draft/feedback state on revocation and on close, and clears tenant caches safely', async () => {
      // Force deterministic non-VN device timezone so useFallbackTimeZone transitions are observable on any host TZ
      const resolvedOptionsSpy = vi
        .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
        .mockReturnValue({
          locale: 'en-US',
          calendar: 'gregory',
          numberingSystem: 'latn',
          timeZone: 'America/Los_Angeles',
        } as Intl.ResolvedDateTimeFormatOptions);

      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);

      try {
        // Seed tenant caches and another tenant's cache
        const calKey = ['meetings', 'calendar-connections', SERVER, ORG_A, USER_1] as const;
        const morningKey = ['meetings', 'morning-notice', SERVER, ORG_A, USER_1] as const;
        const otherOrgKey = ['meetings', 'morning-notice', SERVER, ORG_B, USER_1] as const;
        const otherServerKey = ['meetings', 'morning-notice', OTHER_SERVER, ORG_A, USER_1] as const;
        queryHarness.qc.setQueryData(calKey, [makeConnection()]);
        queryHarness.qc.setQueryData(morningKey, makeMorningState());
        queryHarness.qc.setQueryData(otherOrgKey, makeMorningState());
        queryHarness.qc.setQueryData(otherServerKey, makeMorningState());

        // Sequence of saves:
        // 1) fails with time-zone-not-served (uses America/Los_Angeles)
        // 2) retry with Asia/Ho_Chi_Minh succeeds -> sets useFallbackTimeZone = true
        // 3) next save proves useFallbackTimeZone = true (sends Asia/Ho_Chi_Minh) & fails with time-zone-not-served to populate retry draft
        // 4) after handleRequestClose, next save proves useFallbackTimeZone reset to false (sends America/Los_Angeles) & fails with auth revocation
        actionsMock.setMorningNotice
          .mockResolvedValueOnce({ ok: false, reason: 'time-zone-not-served' })
          .mockResolvedValueOnce({
            ok: true,
            value: makeMorningState({ enabled: true, timeZone: DEFAULT_NOTICE_TIME_ZONE }),
          })
          .mockResolvedValueOnce({ ok: false, reason: 'time-zone-not-served' })
          .mockResolvedValueOnce({ ok: false, reason: 'auth' });

        // Simulate clearScope rejecting to prove it never causes unhandledRejection
        runtimeHarness.clearScope.mockRejectedValueOnce(new Error('disk locked'));
        const onClose = vi.fn();
        const onScopeRevoked = vi.fn();
        const driver = createModalDriver();
        activeDriver = driver;
        const props = makeProps({ onClose, onScopeRevoked });
        let tree = driver.render(props);

        // 1. Trigger time-zone-not-served -> shows retry button -> retry with Asia/Ho_Chi_Minh
        const morningCheckbox = requireByLabel(
          tree,
          stubComponents.CheckboxRow,
          t('meetings.settings.morning.enableLabel'),
        );
        (morningCheckbox.props['onToggle'] as () => void)();
        tree = await driver.settle();
        expect(actionsMock.setMorningNotice).toHaveBeenNthCalledWith(
          1,
          expect.anything(),
          expect.objectContaining({ timeZone: 'America/Los_Angeles' }),
        );

        const retryTzBtn = requireByLabel(
          tree,
          stubComponents.SecondaryButton,
          t('meetings.settings.retryVietnamTimezone'),
        );
        (retryTzBtn.props['onPress'] as () => void)();
        tree = await driver.settle();
        expect(actionsMock.setMorningNotice).toHaveBeenNthCalledWith(
          2,
          expect.anything(),
          expect.objectContaining({ timeZone: DEFAULT_NOTICE_TIME_ZONE }),
        );
        expect(collectText(tree)).toContain(t('meetings.settings.morning.savedOn'));

        // 2. Trigger another save while useFallbackTimeZone is true -> sends Asia/Ho_Chi_Minh and populates morningTzRetry
        const morningCheckbox2 = requireByLabel(
          tree,
          stubComponents.CheckboxRow,
          t('meetings.settings.morning.enableLabel'),
        );
        (morningCheckbox2.props['onToggle'] as () => void)();
        tree = await driver.settle();
        expect(actionsMock.setMorningNotice).toHaveBeenNthCalledWith(
          3,
          expect.anything(),
          expect.objectContaining({ timeZone: DEFAULT_NOTICE_TIME_ZONE }),
        );
        expect(
          findByLabel(
            tree,
            stubComponents.SecondaryButton,
            t('meetings.settings.retryVietnamTimezone'),
          ),
        ).toBeDefined();

        // Close via handleRequestClose -> resets all local draft/feedback/fallback-tz state immediately
        (tree.props['onRequestClose'] as () => void)();
        expect(onClose).toHaveBeenCalledTimes(1);
        tree = driver.flushDirty();
        expect(
          findByLabel(
            tree,
            stubComponents.SecondaryButton,
            t('meetings.settings.retryVietnamTimezone'),
          ),
        ).toBeUndefined();
        expect(collectText(tree)).not.toContain(t('meetings.settings.error.timeZoneNotServed'));

        // 3. Next save proves useFallbackTimeZone was reset back to America/Los_Angeles, then triggers auth revocation
        const morningCheckbox3 = requireByLabel(
          tree,
          stubComponents.CheckboxRow,
          t('meetings.settings.morning.enableLabel'),
        );
        (morningCheckbox3.props['onToggle'] as () => void)();
        await driver.settle();
        expect(actionsMock.setMorningNotice).toHaveBeenNthCalledWith(
          4,
          expect.anything(),
          expect.objectContaining({ timeZone: 'America/Los_Angeles' }),
        );

        expect(runtimeHarness.clearScope).toHaveBeenCalledWith({
          serverUrl: SERVER,
          orgSlug: ORG_A,
          userId: USER_1,
        });
        expect(queryHarness.qc.getQueryData(calKey)).toBeUndefined();
        expect(queryHarness.qc.getQueryData(morningKey)).toBeUndefined();
        expect(queryHarness.qc.getQueryData(otherOrgKey)).toBeDefined();
        expect(queryHarness.qc.getQueryData(otherServerKey)).toBeDefined();
        expect(onScopeRevoked).toHaveBeenCalledWith('auth');
        expect(onClose).toHaveBeenCalledTimes(2);
        expect(unhandled).toHaveLength(0);
      } finally {
        resolvedOptionsSpy.mockRestore();
        process.off('unhandledRejection', onUnhandled);
      }
    });
  });

  describe('Requirement 4: External displayName sanitization and clamped digest minute/timeZone', () => {
    it('strips C0/C1 controls, bidi/format/tag chars, lone surrogates, normalizes NFC, and clamps displayName length', () => {
      const loneHigh = String.fromCharCode(0xd800);
      const loneLow = String.fromCharCode(0xdc00);
      const nfdVietnamese = 'Li\u0323ch Co\u0302ng Ty';
      const dirty = `\u0000\u001b\u202e${loneHigh}${nfdVietnamese}\u200b\u2066\u2069\u{e0041}\r\n\tWork${loneLow}\ufeff`;
      const cleaned = sanitizeCalendarDisplayName(dirty);
      expect(cleaned).toBe('Lịch Công Ty Work');
      expect(cleaned).toBe(cleaned.normalize('NFC'));

      // Empty / invisible-only names sanitize to ''
      expect(sanitizeCalendarDisplayName('\u202e\u200b\u0000\u2800\u3164   ')).toBe('');
      expect(sanitizeCalendarDisplayName(null)).toBe('');
      expect(sanitizeCalendarDisplayName(undefined)).toBe('');

      // Overlong displayName with valid surrogate-pair emoji clamps by code points without leaving lone surrogates
      const emoji = '\u{1f4c5}';
      const overlong = `${'a'.repeat(MAX_CALENDAR_DISPLAY_NAME_LENGTH - 1)}${emoji}extra`;
      const clamped = sanitizeCalendarDisplayName(overlong);
      expect(Array.from(clamped).length).toBeLessThanOrEqual(MAX_CALENDAR_DISPLAY_NAME_LENGTH);
      expect(clamped.endsWith(emoji)).toBe(true);
      expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(clamped)).toBe(false);
    });

    it('renders sanitized calendar displayName and omits colon suffix when displayName sanitizes to empty', () => {
      queryHarness.states['calendar-connections'].data = [
        makeConnection({
          id: CONN_1,
          provider: 'google',
          displayName: '\u202eLich\u0323\u0000\tChinh',
        }),
        makeConnection({
          id: '00000000-0000-4000-8000-000000000402',
          provider: 'microsoft',
          displayName: '\u202e\u200b\u0007   ',
        }),
      ];

      const driver = createModalDriver();
      activeDriver = driver;
      const tree = driver.render(makeProps());
      const texts = collectText(tree);

      expect(texts).toContain(`${t('meetings.settings.calendar.providerGoogle')}: Lich\u0323 Chinh`.normalize('NFC'));
      expect(texts).toContain(t('meetings.settings.calendar.providerMicrosoft'));
      expect(texts.some((txt) => txt.includes('\u202e') || txt.includes('\u0000'))).toBe(false);
    });

    it('clamps personal digest minute to finite integer bounds and scrubs/validates timeZone on render and save', async () => {
      expect(clampPersonalDigestMinute(-50, MORNING_DEFAULT_MINUTE)).toBe(DIGEST_MINUTE_MIN);
      expect(clampPersonalDigestMinute(9999, MORNING_DEFAULT_MINUTE)).toBe(DIGEST_MINUTE_MAX);
      expect(clampPersonalDigestMinute(420.6, MORNING_DEFAULT_MINUTE)).toBe(421);
      expect(clampPersonalDigestMinute(Number.NaN, MORNING_DEFAULT_MINUTE)).toBe(
        MORNING_DEFAULT_MINUTE,
      );
      expect(clampPersonalDigestMinute(Number.POSITIVE_INFINITY, WEEKLY_DEFAULT_MINUTE)).toBe(
        WEEKLY_DEFAULT_MINUTE,
      );

      expect(sanitizeNoticeTimeZone('Asia/Ho_Chi_Minh')).toBe('Asia/Ho_Chi_Minh');
      expect(sanitizeNoticeTimeZone('Asia/Ho_Chi_Minh\u202e\u0000')).toBe('Asia/Ho_Chi_Minh');
      expect(sanitizeNoticeTimeZone('UTC')).toBe('UTC');
      expect(sanitizeNoticeTimeZone('Not/A_Real_Zone')).toBe(DEFAULT_NOTICE_TIME_ZONE);
      expect(sanitizeNoticeTimeZone('../etc/passwd')).toBe(DEFAULT_NOTICE_TIME_ZONE);
      expect(sanitizeNoticeTimeZone('')).toBe(DEFAULT_NOTICE_TIME_ZONE);

      queryHarness.states['morning-notice'].data = makeMorningState({
        enabled: true,
        minute: 99999,
        timeZone: 'Invalid/Zone\u202e',
      });
      queryHarness.states['weekly-notice'].data = makeWeeklyState({
        enabled: true,
        minute: -25,
        timeZone: 'Asia/Bangkok\u200b\u0000',
      });

      actionsMock.setMorningNotice.mockResolvedValueOnce({
        ok: true,
        value: makeMorningState({ enabled: true, minute: 1424, timeZone: DEFAULT_NOTICE_TIME_ZONE }),
      });
      actionsMock.setWeeklyNotice.mockResolvedValueOnce({
        ok: true,
        value: makeWeeklyState({ enabled: true, minute: 15, timeZone: 'Asia/Bangkok' }),
      });

      const driver = createModalDriver();
      activeDriver = driver;
      const tree = driver.render(makeProps());
      const texts = collectText(tree);

      // Morning minute clamped to 1439 (23:59) and invalid timezone scrubbed to fallback
      expect(texts).toContain(t('meetings.settings.timeSelected', { time: '23:59' }));
      expect(texts.some((txt) => txt.includes('Invalid/Zone') || txt.includes('\u202e'))).toBe(false);

      // Weekly minute clamped to 0 (00:00) and control/zero-width chars stripped from Asia/Bangkok
      expect(texts).toContain(t('meetings.settings.timeSelected', { time: '00:00' }));
      expect(texts).toContain(
        t('meetings.settings.timezoneReadout', { zone: 'Asia/Bangkok' }),
      );

      // +15m is disabled for Morning at 1439; -15m is disabled for Weekly at 0
      const minusButtons = findElementsByType(tree, stubComponents.SecondaryButton).filter(
        (el) => el.props['label'] === t('meetings.settings.timeMinus15'),
      );
      const plusButtons = findElementsByType(tree, stubComponents.SecondaryButton).filter(
        (el) => el.props['label'] === t('meetings.settings.timePlus15'),
      );
      expect(minusButtons).toHaveLength(2);
      expect(plusButtons).toHaveLength(2);
      expect(plusButtons[0]?.props['disabled']).toBe(true);
      expect(minusButtons[1]?.props['disabled']).toBe(true);

      // Trigger saves and confirm payloads carry clamped finite minutes and scrubbed timeZones
      const morningMinus = minusButtons[0];
      const weeklyPlus = plusButtons[1];
      if (!morningMinus || !weeklyPlus) {
        throw new Error('Expected time stepper buttons');
      }
      (morningMinus.props['onPress'] as () => void)();
      (weeklyPlus.props['onPress'] as () => void)();
      await driver.settle();

      expect(actionsMock.setMorningNotice).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          minute: 1424,
          timeZone: expect.not.stringContaining('Invalid/Zone'),
        }),
      );
      expect(actionsMock.setWeeklyNotice).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          minute: 15,
          timeZone: 'Asia/Bangkok',
        }),
      );
    });
  });

  describe('Requirement 5: Live-region a11y banners, honest loading/offline states, radiogroup roles, and hygiene', () => {
    it('shows honest loading and offline-no-cache states on Morning and Weekly cards instead of fake enabled:false toggles', () => {
      // Case 1: Online pending -> shows ActivityIndicator + loading copy, zero Morning/Weekly CheckboxRow
      queryHarness.states['calendar-connections'] = {
        data: undefined,
        isPending: true,
        isError: false,
        isFetching: true,
        error: null,
        refetch: vi.fn(),
      };
      queryHarness.states['morning-notice'] = {
        data: undefined,
        isPending: true,
        isError: false,
        isFetching: true,
        error: null,
        refetch: vi.fn(),
      };
      queryHarness.states['weekly-notice'] = {
        data: undefined,
        isPending: true,
        isError: false,
        isFetching: true,
        error: null,
        refetch: vi.fn(),
      };

      const driver = createModalDriver();
      activeDriver = driver;
      const loadingTree = driver.render(makeProps({ isReadOnly: false }));

      expect(findElementsByType(loadingTree, stubComponents.ActivityIndicator)).toHaveLength(3);
      expect(
        findByLabel(
          loadingTree,
          stubComponents.CheckboxRow,
          t('meetings.settings.morning.enableLabel'),
        ),
      ).toBeUndefined();
      expect(
        findByLabel(
          loadingTree,
          stubComponents.CheckboxRow,
          t('meetings.settings.weekly.enableLabel'),
        ),
      ).toBeUndefined();

      // Case 2: Offline with no cache -> shows offline message on all 3 cards, zero fake CheckboxRows
      queryHarness.states['calendar-connections'].isPending = false;
      queryHarness.states['morning-notice'].isPending = false;
      queryHarness.states['weekly-notice'].isPending = false;
      const offlineTree = driver.render(makeProps({ isReadOnly: true }));

      expect(findElementsByType(offlineTree, stubComponents.ActivityIndicator)).toHaveLength(0);
      expect(
        findByLabel(
          offlineTree,
          stubComponents.CheckboxRow,
          t('meetings.settings.morning.enableLabel'),
        ),
      ).toBeUndefined();
      expect(
        findByLabel(
          offlineTree,
          stubComponents.CheckboxRow,
          t('meetings.settings.weekly.enableLabel'),
        ),
      ).toBeUndefined();
      // Top offline banner + 3 cards = 4 offlineReadOnly texts
      const offlineCount = collectText(offlineTree).filter(
        (txt) => txt === t('meetings.settings.offlineReadOnly'),
      ).length;
      expect(offlineCount).toBe(4);

      // Case 3: Offline WITH cached Morning & Weekly data -> shows disabled read-only toggles
      queryHarness.states['morning-notice'].data = makeMorningState({ enabled: true });
      queryHarness.states['weekly-notice'].data = makeWeeklyState({ enabled: true });
      const cachedOfflineTree = driver.render(makeProps({ isReadOnly: true }));
      const morningToggle = requireByLabel(
        cachedOfflineTree,
        stubComponents.CheckboxRow,
        t('meetings.settings.morning.enableLabel'),
      );
      const weeklyToggle = requireByLabel(
        cachedOfflineTree,
        stubComponents.CheckboxRow,
        t('meetings.settings.weekly.enableLabel'),
      );
      expect(morningToggle.props['checked']).toBe(true);
      expect(morningToggle.props['disabled']).toBe(true);
      expect(weeklyToggle.props['checked']).toBe(true);
      expect(weeklyToggle.props['disabled']).toBe(true);
    });

    it('wraps error banners in alert/assertive live regions, info banners in polite live regions, and adds radiogroup role to Morning and Weekly preset rows', async () => {
      // 1. Error banners on all 3 cards have accessibilityRole="alert" + accessibilityLiveRegion="assertive"
      queryHarness.states['calendar-connections'] = {
        data: undefined,
        isPending: false,
        isError: true,
        isFetching: false,
        error: Object.assign(new Error('network'), { reason: 'network' }),
        refetch: vi.fn(),
      };
      queryHarness.states['morning-notice'] = {
        data: undefined,
        isPending: false,
        isError: true,
        isFetching: false,
        error: Object.assign(new Error('network'), { reason: 'network' }),
        refetch: vi.fn(),
      };
      queryHarness.states['weekly-notice'] = {
        data: undefined,
        isPending: false,
        isError: true,
        isFetching: false,
        error: Object.assign(new Error('network'), { reason: 'network' }),
        refetch: vi.fn(),
      };

      const driver = createModalDriver();
      activeDriver = driver;
      const errTree = driver.render(makeProps());
      const alertViews = findElementsByType(errTree, stubComponents.View).filter(
        (el) =>
          el.props['accessibilityRole'] === 'alert' &&
          el.props['accessibilityLiveRegion'] === 'assertive',
      );
      expect(alertViews).toHaveLength(3);

      // 2. Loaded enabled Morning (full mode) + Weekly exposes radiogroup rows and polite disclosure/feedback banners
      queryHarness.states['calendar-connections'] = {
        data: [makeConnection()],
        isPending: false,
        isError: false,
        isFetching: false,
        error: null,
        refetch: vi.fn(),
      };
      queryHarness.states['morning-notice'] = {
        data: makeMorningState({ enabled: true, content: 'full' }),
        isPending: false,
        isError: false,
        isFetching: false,
        error: null,
        refetch: vi.fn(),
      };
      queryHarness.states['weekly-notice'] = {
        data: makeWeeklyState({ enabled: true }),
        isPending: false,
        isError: false,
        isFetching: false,
        error: null,
        refetch: vi.fn(),
      };

      actionsMock.setMorningNotice.mockResolvedValueOnce({
        ok: true,
        value: makeMorningState({ enabled: true, content: 'full' }),
      });

      let tree = driver.render(makeProps());
      const radioGroups = findElementsByType(tree, stubComponents.View).filter(
        (el) => el.props['accessibilityRole'] === 'radiogroup',
      );
      const presetRadioGroups = radioGroups.filter(
        (el) => el.props['accessibilityLabel'] === t('meetings.settings.presetsLabel'),
      );
      expect(presetRadioGroups).toHaveLength(2);
      expect(radioGroups.length).toBeGreaterThanOrEqual(3);

      // Save morning -> info feedback banner has accessibilityLiveRegion="polite" (not alert)
      const morningCheckbox = requireByLabel(
        tree,
        stubComponents.CheckboxRow,
        t('meetings.settings.morning.enableLabel'),
      );
      (morningCheckbox.props['onToggle'] as () => void)();
      tree = await driver.settle();

      const politeBanners = findElementsByType(tree, stubComponents.View).filter(
        (el) =>
          el.props['accessibilityLiveRegion'] === 'polite' &&
          el.props['accessibilityRole'] !== 'alert',
      );
      expect(
        politeBanners.some((el) => collectText(el).includes(t('meetings.settings.morning.savedOn'))),
      ).toBe(true);
      expect(
        politeBanners.some((el) =>
          collectText(el).includes(t('meetings.settings.morning.fullDisclosure')),
        ),
      ).toBe(true);

      // Viewer read-only banner also uses polite live region
      const viewerTree = driver.render(makeProps({ role: 'viewer' }));
      const viewerPolite = findElementsByType(viewerTree, stubComponents.View).filter(
        (el) => el.props['accessibilityLiveRegion'] === 'polite',
      );
      expect(
        viewerPolite.some((el) => collectText(el).includes(t('meetings.settings.viewerReadOnly'))),
      ).toBe(true);
    });

    it('keeps MeetingsPersonalSettingsModal free of raw session.reportKernelError callbacks, fail-open boundUserId checks, em dashes, and coworker chat UI', () => {
      const source = readFileSync(
        join(MOBILE_ROOT, 'src/screens/meetings/MeetingsPersonalSettingsModal.tsx'),
        'utf8',
      );
      expect(source.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(source).not.toContain('\u2014');
      expect(source).not.toContain('bound === null || bound === userId');
      expect(source).not.toContain('onKernelError: (err) => void session.reportKernelError(err)');
      expect(source).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
    });
  });
});
