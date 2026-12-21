// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Mobile MeetingsOrgAdminModal hardening (#10881):
// (1) Strict fail-closed userId / boundUserId binding in session.subscribe and isSameOnlineTenantEpoch,
// (2) Epoch-, scope-, mount-, and abort-fenced onKernelError across all 4 admin queries and 11 mutations,
// (3) Synchronous tap locks on all 5 glossary/links mutations and full session-drift teardown + modal close,
// (4) Single-shot revokedRef latch in handleScopeRevoked reset on visible/currentScope changes,
// (5) Strict ISO validation in formatAdminDateTime, control/bidi/tag/surrogate stripping on rendered text,
//     clamped glossary capacity progressbar accessibilityValue.now, and Banner live-region/alert a11y.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
import type { MinutesTemplateView } from '../src/screens/meetings/model.ts';
import {
  GLOSSARY_TERMS_MAX,
  type GlossaryTermView,
  type GlossaryTerms,
  type OrgMinutesLinkItem,
  type OrgMinutesLinksGovernanceState,
} from '../src/screens/meetings/slice3y-model.ts';
import type {
  MeetingConsentPolicyState,
  MeetingMinutesEsignState,
  MeetingSettings,
} from '../src/screens/meetings/slice3z-model.ts';
import { SERVER } from './helpers.ts';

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

interface RegisteredQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
  staleTime: unknown;
  refetchOnWindowFocus: unknown;
}

type AdminQueryName = 'glossary' | 'org-minutes-links' | 'org-settings' | 'admin-templates';

type MockQueryError = Error & {
  reason?: MeetingActionFailureReason;
  code?: string | null;
};

interface MockQueryState<T> {
  data: T | undefined;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  error: MockQueryError | null;
  refetch: ReturnType<typeof vi.fn>;
}

interface MockActionDeps {
  client: unknown;
  isOffline: boolean;
  onKernelError?: (err: unknown) => void;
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

const MOBILE_ROOT = join(import.meta.dirname, '..');
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const TERM_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_1 = '00000000-0000-4000-8000-000000000301';
const LINK_1 = '00000000-0000-4000-8000-000000000401';
const TEMPLATE_1 = '00000000-0000-4000-8000-000000000501';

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
    clearScope: vi.fn(async (_scope?: unknown) => undefined),
    clientFor: vi.fn((serverUrl: string) => ({ serverUrl })),
    emitSessionChange() {
      for (const listener of Array.from(listeners)) {
        listener();
      }
    },
  };
});

const queryClientHarness = vi.hoisted(() => ({
  removeQueries: vi.fn(),
  invalidateQueries: vi.fn(async (_opts?: unknown) => undefined),
  setQueryData: vi.fn(),
}));

function makeEmptyQueryState<T>(): MockQueryState<T> {
  return {
    data: undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  };
}

const queryHarness = vi.hoisted(() => ({
  registered: {} as Partial<Record<AdminQueryName, RegisteredQuery>>,
  states: {
    glossary: {
      data: undefined as GlossaryTerms | undefined,
      isPending: false,
      isFetching: false,
      isError: false,
      error: null as MockQueryError | null,
      refetch: vi.fn(async () => undefined),
    } as MockQueryState<GlossaryTerms>,
    'org-minutes-links': {
      data: undefined as OrgMinutesLinksGovernanceState | undefined,
      isPending: false,
      isFetching: false,
      isError: false,
      error: null as MockQueryError | null,
      refetch: vi.fn(async () => undefined),
    } as MockQueryState<OrgMinutesLinksGovernanceState>,
    'org-settings': {
      data: undefined as
        | {
            settings: MeetingSettings;
            consentPolicy: MeetingConsentPolicyState;
            minutesEsign: MeetingMinutesEsignState;
          }
        | undefined,
      isPending: false,
      isFetching: false,
      isError: false,
      error: null as MockQueryError | null,
      refetch: vi.fn(async () => undefined),
    } as MockQueryState<{
      settings: MeetingSettings;
      consentPolicy: MeetingConsentPolicyState;
      minutesEsign: MeetingMinutesEsignState;
    }>,
    'admin-templates': {
      data: undefined as { templates: MinutesTemplateView[] } | undefined,
      isPending: false,
      isFetching: false,
      isError: false,
      error: null as MockQueryError | null,
      refetch: vi.fn(async () => undefined),
    } as MockQueryState<{ templates: MinutesTemplateView[] }>,
  },
}));

const actionsMock = vi.hoisted(() => ({
  loadOrgGlossaryTerms: vi.fn(),
  addOrgGlossaryTerm: vi.fn(),
  updateOrgGlossaryTerm: vi.fn(),
  removeOrgGlossaryTerm: vi.fn(),
  loadOrgMinutesLinksGovernance: vi.fn(),
  setOrgMinutesLinkSwitch: vi.fn(),
  revokeMeetingMinutesLink: vi.fn(),
  loadOrgSettingsGovernance: vi.fn(),
  setOrgSettings: vi.fn(),
  setOrgConsentPolicy: vi.fn(),
  setOrgMinutesEsign: vi.fn(),
  loadOrgAdminTemplates: vi.fn(),
  createOrgTemplate: vi.fn(),
  updateOrgTemplate: vi.fn(),
  archiveOrgTemplate: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const Modal = (props: Record<string, unknown>) => props;
  const ScrollView = (props: Record<string, unknown>) => props;
  const View = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const TextInput = (props: Record<string, unknown>) => props;
  const ActivityIndicator = (props: Record<string, unknown>) => props;
  const Badge = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const ChoiceChip = (props: Record<string, unknown>) => props;
  const DangerButton = (props: Record<string, unknown>) => props;
  const PrimaryButton = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const SectionHeading = (props: Record<string, unknown>) => props;
  const Title = (props: Record<string, unknown>) => props;
  const MeetingsOrgSettingsTab = (props: Record<string, unknown>) => props;
  const MeetingsOrgTemplatesTab = (props: Record<string, unknown>) => props;
  return {
    Modal,
    ScrollView,
    View,
    Text,
    TextInput,
    ActivityIndicator,
    Badge,
    Banner,
    Body,
    ChoiceChip,
    DangerButton,
    PrimaryButton,
    SecondaryButton,
    SectionHeading,
    Title,
    MeetingsOrgSettingsTab,
    MeetingsOrgTemplatesTab,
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
    useQueryClient: () => queryClientHarness,
    useQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
      staleTime?: unknown;
      refetchOnWindowFocus?: unknown;
    }) => {
      const key = options.queryKey[1] as AdminQueryName;
      queryHarness.registered[key] = {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
        staleTime: options.staleTime,
        refetchOnWindowFocus: options.refetchOnWindowFocus,
      };
      return queryHarness.states[key];
    },
  };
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
    clientFor: (serverUrl: string) => runtimeHarness.clientFor(serverUrl),
    meetingsCache: {
      epoch: () => runtimeHarness.epoch,
      clearScope: (scope: unknown) => runtimeHarness.clearScope(scope),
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
  DangerButton: stubComponents.DangerButton,
  PrimaryButton: stubComponents.PrimaryButton,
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

vi.mock('../src/screens/meetings/MeetingsOrgSettingsTab.tsx', () => ({
  MeetingsOrgSettingsTab: stubComponents.MeetingsOrgSettingsTab,
}));

vi.mock('../src/screens/meetings/MeetingsOrgTemplatesTab.tsx', () => ({
  MeetingsOrgTemplatesTab: stubComponents.MeetingsOrgTemplatesTab,
}));

vi.mock('../src/screens/meetings/actions.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/screens/meetings/actions.ts')>();
  return {
    ...actual,
    loadOrgGlossaryTerms: (...args: unknown[]) => actionsMock.loadOrgGlossaryTerms(...args),
    addOrgGlossaryTerm: (...args: unknown[]) => actionsMock.addOrgGlossaryTerm(...args),
    updateOrgGlossaryTerm: (...args: unknown[]) => actionsMock.updateOrgGlossaryTerm(...args),
    removeOrgGlossaryTerm: (...args: unknown[]) => actionsMock.removeOrgGlossaryTerm(...args),
    loadOrgMinutesLinksGovernance: (...args: unknown[]) =>
      actionsMock.loadOrgMinutesLinksGovernance(...args),
    setOrgMinutesLinkSwitch: (...args: unknown[]) => actionsMock.setOrgMinutesLinkSwitch(...args),
    revokeMeetingMinutesLink: (...args: unknown[]) => actionsMock.revokeMeetingMinutesLink(...args),
    loadOrgSettingsGovernance: (...args: unknown[]) =>
      actionsMock.loadOrgSettingsGovernance(...args),
    setOrgSettings: (...args: unknown[]) => actionsMock.setOrgSettings(...args),
    setOrgConsentPolicy: (...args: unknown[]) => actionsMock.setOrgConsentPolicy(...args),
    setOrgMinutesEsign: (...args: unknown[]) => actionsMock.setOrgMinutesEsign(...args),
    loadOrgAdminTemplates: (...args: unknown[]) => actionsMock.loadOrgAdminTemplates(...args),
    createOrgTemplate: (...args: unknown[]) => actionsMock.createOrgTemplate(...args),
    updateOrgTemplate: (...args: unknown[]) => actionsMock.updateOrgTemplate(...args),
    archiveOrgTemplate: (...args: unknown[]) => actionsMock.archiveOrgTemplate(...args),
  };
});

import {
  clampGlossaryCapacityNow,
  formatAdminDateTime,
  MeetingsOrgAdminModal,
  sanitizeAdminDisplayText,
} from '../src/screens/meetings/MeetingsOrgAdminModal.tsx';

type ModalProps = Parameters<typeof MeetingsOrgAdminModal>[0];

const tVi = createTranslator('vi');

function resetHarness() {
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

  runtimeHarness.epoch = 1;
  runtimeHarness.sessionState = {
    status: 'active',
    serverUrl: SERVER,
    orgSlug: ORG_A,
  };
  runtimeHarness.boundUserId = USER_1;
  runtimeHarness.listeners.clear();
  runtimeHarness.reportKernelError.mockReset();
  runtimeHarness.clearScope.mockReset();
  runtimeHarness.clearScope.mockResolvedValue(undefined);
  runtimeHarness.clientFor.mockClear();

  queryClientHarness.removeQueries.mockReset();
  queryClientHarness.invalidateQueries.mockReset();
  queryClientHarness.invalidateQueries.mockResolvedValue(undefined);
  queryClientHarness.setQueryData.mockReset();

  queryHarness.registered = {};
  queryHarness.states.glossary = makeEmptyQueryState<GlossaryTerms>();
  queryHarness.states['org-minutes-links'] = makeEmptyQueryState<OrgMinutesLinksGovernanceState>();
  queryHarness.states['org-settings'] = makeEmptyQueryState<{
    settings: MeetingSettings;
    consentPolicy: MeetingConsentPolicyState;
    minutesEsign: MeetingMinutesEsignState;
  }>();
  queryHarness.states['admin-templates'] = makeEmptyQueryState<{
    templates: MinutesTemplateView[];
  }>();

  for (const fn of Object.values(actionsMock)) {
    fn.mockReset();
  }
}

function createModalDriver() {
  let latestProps: ModalProps | null = null;
  let latestTree: ReactNode = null;

  const renderOnce = (props: ModalProps): ReactNode => {
    latestProps = props;
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;

    const tree = MeetingsOrgAdminModal(props);
    latestTree = tree;

    const pending = hookDriver.pendingEffects;
    hookDriver.pendingEffects = [];
    for (const item of pending) {
      const prev = hookDriver.effects[item.idx];
      if (prev && typeof prev.cleanup === 'function') {
        prev.cleanup();
      }
      const cleanup = item.effect();
      hookDriver.effects[item.idx] = { deps: item.deps, cleanup };
    }
    return tree;
  };

  const render = (props: ModalProps): ReactNode => {
    let tree = renderOnce(props);
    let guard = 0;
    while (hookDriver.dirty && guard < 12) {
      guard += 1;
      tree = renderOnce(props);
    }
    return tree;
  };

  const flush = (): ReactNode => {
    if (!latestProps) return latestTree;
    let tree = latestTree;
    let guard = 0;
    while (hookDriver.dirty && guard < 12) {
      guard += 1;
      tree = renderOnce(latestProps);
    }
    return tree;
  };

  const settle = async (): Promise<ReactNode> => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
    return flush();
  };

  const unmount = () => {
    for (const record of hookDriver.effects) {
      if (record && typeof record.cleanup === 'function') {
        record.cleanup();
      }
    }
    hookDriver.effects = [];
  };

  return {
    render,
    rerender: () => (latestProps ? render(latestProps) : null),
    flush,
    settle,
    unmount,
    tree: () => latestTree,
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
    onOpenMeeting: vi.fn(),
    onScopeRevoked: vi.fn(),
    ...overrides,
  };
}

function makeGlossaryTerm(overrides: Partial<GlossaryTermView> = {}): GlossaryTermView {
  return {
    id: TERM_1,
    term: 'Ludy OS',
    createdAt: '2026-12-18T05:00:00.000Z',
    updatedAt: '2026-12-18T05:00:00.000Z',
    ...overrides,
  };
}

function makeOrgLink(overrides: Partial<OrgMinutesLinkItem> = {}): OrgMinutesLinkItem {
  return {
    id: LINK_1,
    meetingId: MEETING_1,
    meetingTitle: 'Họp giao ban tuần',
    canOpenMeeting: true,
    createdByName: 'Minh An',
    createdAt: '2026-12-18T05:00:00.000Z',
    expiresAt: '2027-01-17T05:00:00.000Z',
    views: 3,
    firstViewedAt: '2026-12-18T06:00:00.000Z',
    ...overrides,
  };
}

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): Array<ReactElement<Record<string, unknown>>> {
  const out: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (cur: ReactNode) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const child of cur) visit(child);
      return;
    }
    if (isValidElement(cur)) {
      const el = cur as ReactElement<Record<string, unknown>>;
      if (predicate(el)) out.push(el);
      visit(el.props['children'] as ReactNode);
    }
  };
  visit(node);
  return out;
}

function findElementsByType(
  node: ReactNode,
  component: unknown,
): Array<ReactElement<Record<string, unknown>>> {
  return findElements(node, (el) => el.type === component);
}

function collectText(node: ReactNode): string[] {
  const out: string[] = [];
  const visit = (cur: ReactNode) => {
    if (typeof cur === 'string' || typeof cur === 'number') {
      out.push(String(cur));
      return;
    }
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const child of cur) visit(child);
      return;
    }
    if (isValidElement(cur)) {
      const el = cur as ReactElement<Record<string, unknown>>;
      visit(el.props['children'] as ReactNode);
    }
  };
  visit(node);
  return out;
}

function requireButton(
  tree: ReactNode,
  component: unknown,
  label: string,
): ReactElement<Record<string, unknown>> {
  const match = findElementsByType(tree, component).find((el) => el.props['label'] === label);
  if (!match) {
    throw new Error(`Expected button with label "${label}"`);
  }
  return match;
}

function requireTextInputByLabel(
  tree: ReactNode,
  accessibilityLabel: string,
): ReactElement<Record<string, unknown>> {
  const match = findElementsByType(tree, stubComponents.TextInput).find(
    (el) => el.props['accessibilityLabel'] === accessibilityLabel,
  );
  if (!match) {
    throw new Error(`Expected TextInput with accessibilityLabel "${accessibilityLabel}"`);
  }
  return match;
}

function requireQuery(name: AdminQueryName): RegisteredQuery {
  const reg = queryHarness.registered[name];
  if (!reg) {
    throw new Error(`Expected query "${name}" to be registered`);
  }
  return reg;
}

describe('MeetingsOrgAdminModal hardening (#10881)', () => {
  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    resetHarness();
  });

  describe('1. Strict fail-closed userId / boundUserId binding', () => {
    it('disables all 4 admin queries and fails closed on queryFn when userId is null or whitespace', async () => {
      for (const badUserId of [null, '', '   '] as const) {
        resetHarness();
        const driver = createModalDriver();
        driver.render(makeProps({ userId: badUserId }));

        expect(requireQuery('glossary').enabled).toBe(false);
        expect(requireQuery('org-minutes-links').enabled).toBe(false);
        expect(requireQuery('org-settings').enabled).toBe(false);
        expect(requireQuery('admin-templates').enabled).toBe(false);

        const ac = new AbortController();
        for (const qName of [
          'glossary',
          'org-minutes-links',
          'org-settings',
          'admin-templates',
        ] as const) {
          await expect(requireQuery(qName).queryFn({ signal: ac.signal })).rejects.toThrow(
            'stale-session',
          );
        }
        expect(actionsMock.loadOrgGlossaryTerms).not.toHaveBeenCalled();
        expect(actionsMock.loadOrgMinutesLinksGovernance).not.toHaveBeenCalled();
        expect(actionsMock.loadOrgSettingsGovernance).not.toHaveBeenCalled();
        expect(actionsMock.loadOrgAdminTemplates).not.toHaveBeenCalled();
      }
    });

    it('fails closed on all 4 queries and mutations when session.boundUserId() is null or mismatched', async () => {
      for (const badBound of [null, USER_2] as const) {
        resetHarness();
        runtimeHarness.boundUserId = badBound;
        queryHarness.states.glossary.data = { terms: [makeGlossaryTerm()] };
        queryHarness.states['org-minutes-links'].data = {
          enabled: true,
          items: [makeOrgLink()],
        };

        const driver = createModalDriver();
        let tree = driver.render(makeProps());

        const ac = new AbortController();
        for (const qName of [
          'glossary',
          'org-minutes-links',
          'org-settings',
          'admin-templates',
        ] as const) {
          await expect(requireQuery(qName).queryFn({ signal: ac.signal })).rejects.toThrow(
            'stale-session',
          );
        }

        // Glossary Add fails closed without firing RPC
        const addInput = requireTextInputByLabel(tree, tVi('meetings.admin.glossary.addLabel'));
        (addInput.props['onChangeText'] as (v: string) => void)('MISA AMIS');
        tree = driver.flush();
        const addBtn = requireButton(
          tree,
          stubComponents.PrimaryButton,
          tVi('meetings.admin.glossary.addButton'),
        );
        (addBtn.props['onPress'] as () => void)();
        await driver.settle();
        expect(actionsMock.addOrgGlossaryTerm).not.toHaveBeenCalled();

        // Settings tab handlers fail closed without firing RPC
        const settingsTabBtn = requireButton(
          tree,
          stubComponents.ChoiceChip,
          tVi('meetings.admin.tabSettings'),
        );
        (settingsTabBtn.props['onPress'] as () => void)();
        tree = driver.flush();
        const settingsTab = findElementsByType(tree, stubComponents.MeetingsOrgSettingsTab)[0];
        expect(settingsTab).toBeDefined();
        const onSaveSettings = settingsTab!.props['onSaveSettings'] as (
          input: MeetingSettings,
        ) => Promise<boolean>;
        const onSaveConsent = settingsTab!.props['onSaveConsent'] as (
          policy: 'standard' | 'strict',
        ) => Promise<boolean>;
        const onSaveEsign = settingsTab!.props['onSaveEsign'] as (
          enabled: boolean,
        ) => Promise<boolean>;
        expect(
          await onSaveSettings({
            audioRetentionDays: 30,
            videoRetentionDays: 7,
            textRetentionDays: 365,
          }),
        ).toBe(false);
        expect(await onSaveConsent('strict')).toBe(false);
        expect(await onSaveEsign(true)).toBe(false);
        expect(actionsMock.setOrgSettings).not.toHaveBeenCalled();
        expect(actionsMock.setOrgConsentPolicy).not.toHaveBeenCalled();
        expect(actionsMock.setOrgMinutesEsign).not.toHaveBeenCalled();

        // Templates tab handlers fail closed without firing RPC
        const templatesTabBtn = requireButton(
          tree,
          stubComponents.ChoiceChip,
          tVi('meetings.admin.tabTemplates'),
        );
        (templatesTabBtn.props['onPress'] as () => void)();
        tree = driver.flush();
        const templatesTab = findElementsByType(tree, stubComponents.MeetingsOrgTemplatesTab)[0];
        expect(templatesTab).toBeDefined();
        const onCreate = templatesTab!.props['onCreate'] as (input: {
          name: string;
          sections: Array<{ title: string; hint: string }>;
        }) => Promise<boolean>;
        const onUpdate = templatesTab!.props['onUpdate'] as (
          id: string,
          input: { name: string; sections: Array<{ title: string; hint: string }> },
        ) => Promise<boolean>;
        const onArchive = templatesTab!.props['onArchive'] as (id: string) => Promise<boolean>;
        expect(await onCreate({ name: 'Sale', sections: [{ title: 'T1', hint: 'H1' }] })).toBe(
          false,
        );
        expect(
          await onUpdate(TEMPLATE_1, { name: 'Sale', sections: [{ title: 'T1', hint: 'H1' }] }),
        ).toBe(false);
        expect(await onArchive(TEMPLATE_1)).toBe(false);
        expect(actionsMock.createOrgTemplate).not.toHaveBeenCalled();
        expect(actionsMock.updateOrgTemplate).not.toHaveBeenCalled();
        expect(actionsMock.archiveOrgTemplate).not.toHaveBeenCalled();
      }
    });
  });

  describe('2. Epoch-, scope-, mount-, and abort-fenced onKernelError across all queries and mutations', () => {
    it('forwards onKernelError when active and fences late 401/403 across all 4 admin queries', async () => {
      const queryCases: Array<{
        name: AdminQueryName;
        mockFn: ReturnType<typeof vi.fn>;
      }> = [
        { name: 'glossary', mockFn: actionsMock.loadOrgGlossaryTerms },
        { name: 'org-minutes-links', mockFn: actionsMock.loadOrgMinutesLinksGovernance },
        { name: 'org-settings', mockFn: actionsMock.loadOrgSettingsGovernance },
        { name: 'admin-templates', mockFn: actionsMock.loadOrgAdminTemplates },
      ];

      for (const { name, mockFn } of queryCases) {
        // Active matching tenant + epoch forwards error
        resetHarness();
        const driver = createModalDriver();
        driver.render(makeProps());
        mockFn.mockImplementationOnce(async (deps: MockActionDeps) => {
          deps.onKernelError?.({ status: 401, code: 'UNAUTHORIZED' });
          return { ok: false, reason: 'auth' };
        });
        const ac1 = new AbortController();
        await expect(requireQuery(name).queryFn({ signal: ac1.signal })).rejects.toThrow('auth');
        expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

        // Epoch drift, org switch, boundUserId null, signal abort, and unmount all suppress onKernelError
        for (const driftMode of ['epoch', 'org', 'bound-null', 'abort', 'unmount'] as const) {
          resetHarness();
          const driftDriver = createModalDriver();
          driftDriver.render(makeProps());
          const deferred = createDeferred<{ ok: false; reason: 'auth' }>();
          let capturedOnError: ((err: unknown) => void) | undefined;
          mockFn.mockImplementationOnce((deps: MockActionDeps) => {
            capturedOnError = deps.onKernelError;
            return deferred.promise;
          });
          const ac = new AbortController();
          const pending = requireQuery(name).queryFn({ signal: ac.signal });
          expect(capturedOnError).toBeTypeOf('function');

          if (driftMode === 'epoch') {
            runtimeHarness.epoch += 1;
          } else if (driftMode === 'org') {
            runtimeHarness.sessionState = {
              status: 'active',
              serverUrl: SERVER,
              orgSlug: ORG_B,
            };
          } else if (driftMode === 'bound-null') {
            runtimeHarness.boundUserId = null;
          } else if (driftMode === 'abort') {
            ac.abort();
          } else {
            driftDriver.unmount();
          }

          capturedOnError?.({ status: 401, code: 'UNAUTHORIZED' });
          deferred.resolve({ ok: false, reason: 'auth' });
          await expect(pending).rejects.toThrow('stale-session');
          expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
        }
      }
    });

    it('fences late onKernelError on all 5 glossary/links mutations and all 6 settings/templates mutations', async () => {
      // Helper verifying both active forwarding and epoch-drifted suppression for a mutation trigger
      const verifyMutationFencing = async (
        label: string,
        mockFn: ReturnType<typeof vi.fn>,
        trigger: (driver: ReturnType<typeof createModalDriver>) => Promise<void> | void,
      ) => {
        // Active matching tenant forwards error
        resetHarness();
        queryHarness.states.glossary.data = { terms: [makeGlossaryTerm()] };
        queryHarness.states['org-minutes-links'].data = { enabled: true, items: [makeOrgLink()] };
        const activeDriver = createModalDriver();
        activeDriver.render(makeProps());
        mockFn.mockImplementationOnce(async (deps: MockActionDeps) => {
          deps.onKernelError?.({ status: 403, code: 'FORBIDDEN' });
          return { ok: false, reason: 'refused' };
        });
        await trigger(activeDriver);
        await activeDriver.settle();
        expect(runtimeHarness.reportKernelError, `${label} active`).toHaveBeenCalledTimes(1);

        // Late 401 after epoch bump is suppressed
        resetHarness();
        queryHarness.states.glossary.data = { terms: [makeGlossaryTerm()] };
        queryHarness.states['org-minutes-links'].data = { enabled: true, items: [makeOrgLink()] };
        const staleDriver = createModalDriver();
        staleDriver.render(makeProps());
        const deferred = createDeferred<{ ok: false; reason: 'auth' }>();
        let capturedOnError: ((err: unknown) => void) | undefined;
        mockFn.mockImplementationOnce((deps: MockActionDeps) => {
          capturedOnError = deps.onKernelError;
          return deferred.promise;
        });
        const runPromise = trigger(staleDriver);
        expect(capturedOnError, `${label} captured`).toBeTypeOf('function');
        runtimeHarness.epoch += 1;
        capturedOnError?.({ status: 401, code: 'UNAUTHORIZED' });
        deferred.resolve({ ok: false, reason: 'auth' });
        await runPromise;
        await staleDriver.settle();
        expect(runtimeHarness.reportKernelError, `${label} stale`).not.toHaveBeenCalled();
      };

      // 1. Add glossary term
      await verifyMutationFencing('addOrgGlossaryTerm', actionsMock.addOrgGlossaryTerm, (driver) => {
        const input = requireTextInputByLabel(
          driver.tree(),
          tVi('meetings.admin.glossary.addLabel'),
        );
        (input.props['onChangeText'] as (v: string) => void)('MISA AMIS');
        const tree = driver.flush();
        const btn = requireButton(
          tree,
          stubComponents.PrimaryButton,
          tVi('meetings.admin.glossary.addButton'),
        );
        (btn.props['onPress'] as () => void)();
      });

      // 2. Update glossary term
      await verifyMutationFencing(
        'updateOrgGlossaryTerm',
        actionsMock.updateOrgGlossaryTerm,
        (driver) => {
          const editBtn = requireButton(
            driver.tree(),
            stubComponents.SecondaryButton,
            tVi('meetings.admin.glossary.edit'),
          );
          (editBtn.props['onPress'] as () => void)();
          let tree = driver.flush();
          const editInput = requireTextInputByLabel(tree, 'Ludy OS');
          (editInput.props['onChangeText'] as (v: string) => void)('Ludy Business OS');
          tree = driver.flush();
          const saveBtn = requireButton(
            tree,
            stubComponents.PrimaryButton,
            tVi('meetings.admin.glossary.save'),
          );
          (saveBtn.props['onPress'] as () => void)();
        },
      );

      // 3. Remove glossary term
      await verifyMutationFencing(
        'removeOrgGlossaryTerm',
        actionsMock.removeOrgGlossaryTerm,
        (driver) => {
          const removeBtn = requireButton(
            driver.tree(),
            stubComponents.SecondaryButton,
            tVi('meetings.admin.glossary.remove'),
          );
          (removeBtn.props['onPress'] as () => void)();
          const tree = driver.flush();
          const confirmBtn = requireButton(
            tree,
            stubComponents.DangerButton,
            tVi('meetings.admin.glossary.removeConfirmButton'),
          );
          (confirmBtn.props['onPress'] as () => void)();
        },
      );

      // 4. Toggle org minutes links kill switch
      await verifyMutationFencing(
        'setOrgMinutesLinkSwitch',
        actionsMock.setOrgMinutesLinkSwitch,
        (driver) => {
          const linksTab = requireButton(
            driver.tree(),
            stubComponents.ChoiceChip,
            tVi('meetings.admin.tabLinks', { count: '1' }),
          );
          (linksTab.props['onPress'] as () => void)();
          let tree = driver.flush();
          const turnOffBtn = requireButton(
            tree,
            stubComponents.SecondaryButton,
            tVi('meetings.admin.links.turnOff'),
          );
          (turnOffBtn.props['onPress'] as () => void)();
          tree = driver.flush();
          const confirmBtn = requireButton(
            tree,
            stubComponents.DangerButton,
            tVi('meetings.admin.links.confirmSwitchButton'),
          );
          (confirmBtn.props['onPress'] as () => void)();
        },
      );

      // 5. Revoke org minutes link
      await verifyMutationFencing(
        'revokeMeetingMinutesLink',
        actionsMock.revokeMeetingMinutesLink,
        (driver) => {
          const linksTab = requireButton(
            driver.tree(),
            stubComponents.ChoiceChip,
            tVi('meetings.admin.tabLinks', { count: '1' }),
          );
          (linksTab.props['onPress'] as () => void)();
          let tree = driver.flush();
          const revokeBtn = requireButton(
            tree,
            stubComponents.SecondaryButton,
            tVi('meetings.admin.links.revoke'),
          );
          (revokeBtn.props['onPress'] as () => void)();
          tree = driver.flush();
          const confirmBtn = requireButton(
            tree,
            stubComponents.DangerButton,
            tVi('meetings.admin.links.revokeConfirmButton'),
          );
          (confirmBtn.props['onPress'] as () => void)();
        },
      );

      // 6-8. Org Settings, Consent Policy, Minutes E-sign
      await verifyMutationFencing('setOrgSettings', actionsMock.setOrgSettings, async (driver) => {
        const tabBtn = requireButton(
          driver.tree(),
          stubComponents.ChoiceChip,
          tVi('meetings.admin.tabSettings'),
        );
        (tabBtn.props['onPress'] as () => void)();
        const tree = driver.flush();
        const tab = findElementsByType(tree, stubComponents.MeetingsOrgSettingsTab)[0]!;
        await (tab.props['onSaveSettings'] as (v: MeetingSettings) => Promise<boolean>)({
          audioRetentionDays: 30,
          videoRetentionDays: 7,
          textRetentionDays: 365,
        });
      });

      await verifyMutationFencing(
        'setOrgConsentPolicy',
        actionsMock.setOrgConsentPolicy,
        async (driver) => {
          const tabBtn = requireButton(
            driver.tree(),
            stubComponents.ChoiceChip,
            tVi('meetings.admin.tabSettings'),
          );
          (tabBtn.props['onPress'] as () => void)();
          const tree = driver.flush();
          const tab = findElementsByType(tree, stubComponents.MeetingsOrgSettingsTab)[0]!;
          await (tab.props['onSaveConsent'] as (v: 'standard' | 'strict') => Promise<boolean>)(
            'strict',
          );
        },
      );

      await verifyMutationFencing(
        'setOrgMinutesEsign',
        actionsMock.setOrgMinutesEsign,
        async (driver) => {
          const tabBtn = requireButton(
            driver.tree(),
            stubComponents.ChoiceChip,
            tVi('meetings.admin.tabSettings'),
          );
          (tabBtn.props['onPress'] as () => void)();
          const tree = driver.flush();
          const tab = findElementsByType(tree, stubComponents.MeetingsOrgSettingsTab)[0]!;
          await (tab.props['onSaveEsign'] as (v: boolean) => Promise<boolean>)(true);
        },
      );

      // 9-11. Create, Update, Archive Templates
      await verifyMutationFencing(
        'createOrgTemplate',
        actionsMock.createOrgTemplate,
        async (driver) => {
          const tabBtn = requireButton(
            driver.tree(),
            stubComponents.ChoiceChip,
            tVi('meetings.admin.tabTemplates'),
          );
          (tabBtn.props['onPress'] as () => void)();
          const tree = driver.flush();
          const tab = findElementsByType(tree, stubComponents.MeetingsOrgTemplatesTab)[0]!;
          await (
            tab.props['onCreate'] as (input: {
              name: string;
              sections: Array<{ title: string; hint: string }>;
            }) => Promise<boolean>
          )({ name: 'Họp dự án', sections: [{ title: 'Tóm tắt', hint: 'Nội dung' }] });
        },
      );

      await verifyMutationFencing(
        'updateOrgTemplate',
        actionsMock.updateOrgTemplate,
        async (driver) => {
          const tabBtn = requireButton(
            driver.tree(),
            stubComponents.ChoiceChip,
            tVi('meetings.admin.tabTemplates'),
          );
          (tabBtn.props['onPress'] as () => void)();
          const tree = driver.flush();
          const tab = findElementsByType(tree, stubComponents.MeetingsOrgTemplatesTab)[0]!;
          await (
            tab.props['onUpdate'] as (
              id: string,
              input: { name: string; sections: Array<{ title: string; hint: string }> },
            ) => Promise<boolean>
          )(TEMPLATE_1, {
            name: 'Họp dự án v2',
            sections: [{ title: 'Tóm tắt', hint: 'Nội dung' }],
          });
        },
      );

      await verifyMutationFencing(
        'archiveOrgTemplate',
        actionsMock.archiveOrgTemplate,
        async (driver) => {
          const tabBtn = requireButton(
            driver.tree(),
            stubComponents.ChoiceChip,
            tVi('meetings.admin.tabTemplates'),
          );
          (tabBtn.props['onPress'] as () => void)();
          const tree = driver.flush();
          const tab = findElementsByType(tree, stubComponents.MeetingsOrgTemplatesTab)[0]!;
          await (tab.props['onArchive'] as (id: string) => Promise<boolean>)(TEMPLATE_1);
        },
      );
    });
  });

  describe('3. Synchronous tap locks on all 5 glossary/links mutations and full session-drift teardown', () => {
    it('prevents rapid synchronous double-taps on all 5 glossary/links mutations and unlocks after settlement', async () => {
      // 1) handleAddTerm
      {
        resetHarness();
        queryHarness.states.glossary.data = { terms: [makeGlossaryTerm()] };
        const deferred = createDeferred<{ ok: true; value: { termId: string } }>();
        actionsMock.addOrgGlossaryTerm.mockReturnValueOnce(deferred.promise);

        const driver = createModalDriver();
        let tree = driver.render(makeProps());
        const input = requireTextInputByLabel(tree, tVi('meetings.admin.glossary.addLabel'));
        (input.props['onChangeText'] as (v: string) => void)('MISA AMIS');
        tree = driver.flush();
        const addBtn = requireButton(
          tree,
          stubComponents.PrimaryButton,
          tVi('meetings.admin.glossary.addButton'),
        );
        const onPress = addBtn.props['onPress'] as () => void;
        // Rapid double-tap before React re-renders
        onPress();
        onPress();
        expect(actionsMock.addOrgGlossaryTerm).toHaveBeenCalledTimes(1);

        deferred.resolve({ ok: true, value: { termId: '00000000-0000-4000-8000-000000000299' } });
        tree = await driver.settle();

        // Unlocks after settlement
        actionsMock.addOrgGlossaryTerm.mockResolvedValueOnce({
          ok: true,
          value: { termId: '00000000-0000-4000-8000-000000000298' },
        });
        const input2 = requireTextInputByLabel(tree, tVi('meetings.admin.glossary.addLabel'));
        (input2.props['onChangeText'] as (v: string) => void)('Fast Accounting');
        tree = driver.flush();
        const addBtn2 = requireButton(
          tree,
          stubComponents.PrimaryButton,
          tVi('meetings.admin.glossary.addButton'),
        );
        (addBtn2.props['onPress'] as () => void)();
        await driver.settle();
        expect(actionsMock.addOrgGlossaryTerm).toHaveBeenCalledTimes(2);
      }

      // 2) handleSaveEditTerm
      {
        resetHarness();
        queryHarness.states.glossary.data = { terms: [makeGlossaryTerm()] };
        const deferred = createDeferred<{ ok: true; value: { termId: string } }>();
        actionsMock.updateOrgGlossaryTerm.mockReturnValueOnce(deferred.promise);

        const driver = createModalDriver();
        let tree = driver.render(makeProps());
        const editBtn = requireButton(
          tree,
          stubComponents.SecondaryButton,
          tVi('meetings.admin.glossary.edit'),
        );
        (editBtn.props['onPress'] as () => void)();
        tree = driver.flush();
        const editInput = requireTextInputByLabel(tree, 'Ludy OS');
        (editInput.props['onChangeText'] as (v: string) => void)('Ludy ERP');
        tree = driver.flush();
        const saveBtn = requireButton(
          tree,
          stubComponents.PrimaryButton,
          tVi('meetings.admin.glossary.save'),
        );
        const onPress = saveBtn.props['onPress'] as () => void;
        onPress();
        onPress();
        expect(actionsMock.updateOrgGlossaryTerm).toHaveBeenCalledTimes(1);

        deferred.resolve({ ok: true, value: { termId: TERM_1 } });
        await driver.settle();
      }

      // 3) handleConfirmRemoveTerm
      {
        resetHarness();
        queryHarness.states.glossary.data = { terms: [makeGlossaryTerm()] };
        const deferred = createDeferred<{ ok: true; value: { termId: string } }>();
        actionsMock.removeOrgGlossaryTerm.mockReturnValueOnce(deferred.promise);

        const driver = createModalDriver();
        let tree = driver.render(makeProps());
        const removeBtn = requireButton(
          tree,
          stubComponents.SecondaryButton,
          tVi('meetings.admin.glossary.remove'),
        );
        (removeBtn.props['onPress'] as () => void)();
        tree = driver.flush();
        const confirmBtn = requireButton(
          tree,
          stubComponents.DangerButton,
          tVi('meetings.admin.glossary.removeConfirmButton'),
        );
        const onPress = confirmBtn.props['onPress'] as () => void;
        onPress();
        onPress();
        expect(actionsMock.removeOrgGlossaryTerm).toHaveBeenCalledTimes(1);

        deferred.resolve({ ok: true, value: { termId: TERM_1 } });
        await driver.settle();
      }

      // 4) handleConfirmSwitchToggle
      {
        resetHarness();
        queryHarness.states['org-minutes-links'].data = { enabled: true, items: [makeOrgLink()] };
        const deferred = createDeferred<{ ok: true; value: { enabled: boolean } }>();
        actionsMock.setOrgMinutesLinkSwitch.mockReturnValueOnce(deferred.promise);

        const driver = createModalDriver();
        let tree = driver.render(makeProps());
        const linksTab = requireButton(
          tree,
          stubComponents.ChoiceChip,
          tVi('meetings.admin.tabLinks', { count: '1' }),
        );
        (linksTab.props['onPress'] as () => void)();
        tree = driver.flush();
        const turnOffBtn = requireButton(
          tree,
          stubComponents.SecondaryButton,
          tVi('meetings.admin.links.turnOff'),
        );
        (turnOffBtn.props['onPress'] as () => void)();
        tree = driver.flush();
        const confirmBtn = requireButton(
          tree,
          stubComponents.DangerButton,
          tVi('meetings.admin.links.confirmSwitchButton'),
        );
        const onPress = confirmBtn.props['onPress'] as () => void;
        onPress();
        onPress();
        expect(actionsMock.setOrgMinutesLinkSwitch).toHaveBeenCalledTimes(1);

        deferred.resolve({ ok: true, value: { enabled: false } });
        await driver.settle();
      }

      // 5) handleConfirmRevokeLink
      {
        resetHarness();
        queryHarness.states['org-minutes-links'].data = { enabled: true, items: [makeOrgLink()] };
        const deferred = createDeferred<{ ok: true; value: { linkId: string } }>();
        actionsMock.revokeMeetingMinutesLink.mockReturnValueOnce(deferred.promise);

        const driver = createModalDriver();
        let tree = driver.render(makeProps());
        const linksTab = requireButton(
          tree,
          stubComponents.ChoiceChip,
          tVi('meetings.admin.tabLinks', { count: '1' }),
        );
        (linksTab.props['onPress'] as () => void)();
        tree = driver.flush();
        const revokeBtn = requireButton(
          tree,
          stubComponents.SecondaryButton,
          tVi('meetings.admin.links.revoke'),
        );
        (revokeBtn.props['onPress'] as () => void)();
        tree = driver.flush();
        const confirmBtn = requireButton(
          tree,
          stubComponents.DangerButton,
          tVi('meetings.admin.links.revokeConfirmButton'),
        );
        const onPress = confirmBtn.props['onPress'] as () => void;
        onPress();
        onPress();
        expect(actionsMock.revokeMeetingMinutesLink).toHaveBeenCalledTimes(1);

        deferred.resolve({ ok: true, value: { linkId: LINK_1 } });
        await driver.settle();
      }
    });

    it('wipes all drafts and confirmation targets, removes admin queries, and closes modal on session/tenant drift', () => {
      queryHarness.states.glossary.data = { terms: [makeGlossaryTerm()] };
      queryHarness.states['org-minutes-links'].data = { enabled: true, items: [makeOrgLink()] };

      const onClose = vi.fn();
      const driver = createModalDriver();
      let tree = driver.render(makeProps({ onClose }));

      // Populate newTermText, glossarySearch, and arm edit + remove confirmation on glossary tab
      const addInput = requireTextInputByLabel(tree, tVi('meetings.admin.glossary.addLabel'));
      (addInput.props['onChangeText'] as (v: string) => void)('Draft Term');
      const searchInput = requireTextInputByLabel(
        tree,
        tVi('meetings.admin.glossary.searchPlaceholder'),
      );
      (searchInput.props['onChangeText'] as (v: string) => void)('Ludy');
      tree = driver.flush();

      const removeBtn = requireButton(
        tree,
        stubComponents.SecondaryButton,
        tVi('meetings.admin.glossary.remove'),
      );
      (removeBtn.props['onPress'] as () => void)();
      tree = driver.flush();

      // Switch to links tab and arm confirmSwitchTarget + confirmRevokeLinkId
      const linksTabBtn = requireButton(
        tree,
        stubComponents.ChoiceChip,
        tVi('meetings.admin.tabLinks', { count: '1' }),
      );
      (linksTabBtn.props['onPress'] as () => void)();
      tree = driver.flush();
      const turnOffBtn = requireButton(
        tree,
        stubComponents.SecondaryButton,
        tVi('meetings.admin.links.turnOff'),
      );
      (turnOffBtn.props['onPress'] as () => void)();
      const revokeBtn = requireButton(
        tree,
        stubComponents.SecondaryButton,
        tVi('meetings.admin.links.revoke'),
      );
      (revokeBtn.props['onPress'] as () => void)();
      tree = driver.flush();

      expect(
        findElementsByType(tree, stubComponents.DangerButton).some(
          (b) => b.props['label'] === tVi('meetings.admin.links.confirmSwitchButton'),
        ),
      ).toBe(true);
      expect(
        findElementsByType(tree, stubComponents.DangerButton).some(
          (b) => b.props['label'] === tVi('meetings.admin.links.revokeConfirmButton'),
        ),
      ).toBe(true);

      // Simulate boundUserId drifting to null (strict fail-closed)
      runtimeHarness.boundUserId = null;
      runtimeHarness.emitSessionChange();
      tree = driver.flush();

      expect(onClose).toHaveBeenCalledTimes(1);
      expect(queryClientHarness.removeQueries).toHaveBeenCalledTimes(4);

      // Links confirmations are cleared
      expect(
        findElementsByType(tree, stubComponents.DangerButton).some(
          (b) => b.props['label'] === tVi('meetings.admin.links.confirmSwitchButton'),
        ),
      ).toBe(false);
      expect(
        findElementsByType(tree, stubComponents.DangerButton).some(
          (b) => b.props['label'] === tVi('meetings.admin.links.revokeConfirmButton'),
        ),
      ).toBe(false);

      // Switch back to glossary tab and verify drafts & remove confirmation are wiped
      const glossaryTabBtn = requireButton(
        tree,
        stubComponents.ChoiceChip,
        tVi('meetings.admin.tabGlossary', { count: '1', max: String(GLOSSARY_TERMS_MAX) }),
      );
      (glossaryTabBtn.props['onPress'] as () => void)();
      tree = driver.flush();

      expect(
        requireTextInputByLabel(tree, tVi('meetings.admin.glossary.addLabel')).props['value'],
      ).toBe('');
      expect(
        requireTextInputByLabel(tree, tVi('meetings.admin.glossary.searchPlaceholder')).props[
          'value'
        ],
      ).toBe('');
      expect(
        findElementsByType(tree, stubComponents.DangerButton).some(
          (b) => b.props['label'] === tVi('meetings.admin.glossary.removeConfirmButton'),
        ),
      ).toBe(false);

      // Re-bind user and verify editingTermText + edit mode are also cleared on tenant drift
      runtimeHarness.boundUserId = USER_1;
      runtimeHarness.sessionState = {
        status: 'active',
        serverUrl: SERVER,
        orgSlug: ORG_A,
      };
      tree = driver.render(makeProps({ onClose }));
      const editBtn = requireButton(
        tree,
        stubComponents.SecondaryButton,
        tVi('meetings.admin.glossary.edit'),
      );
      (editBtn.props['onPress'] as () => void)();
      tree = driver.flush();
      const editInput = requireTextInputByLabel(tree, 'Ludy OS');
      (editInput.props['onChangeText'] as (v: string) => void)('Edited Secret Term');
      tree = driver.flush();
      expect(requireTextInputByLabel(tree, 'Ludy OS').props['value']).toBe('Edited Secret Term');

      // Switch org -> wipes editingTermText, exits edit mode, and closes modal
      runtimeHarness.sessionState = {
        status: 'active',
        serverUrl: SERVER,
        orgSlug: ORG_B,
      };
      runtimeHarness.emitSessionChange();
      tree = driver.flush();
      expect(onClose).toHaveBeenCalledTimes(2);
      expect(
        findElementsByType(tree, stubComponents.TextInput).some(
          (el) => el.props['value'] === 'Edited Secret Term',
        ),
      ).toBe(false);
    });

    it('clears transient drafts when going read-only without force-closing on same tenant/epoch', () => {
      queryHarness.states.glossary.data = { terms: [makeGlossaryTerm()] };
      const onClose = vi.fn();
      const driver = createModalDriver();
      let tree = driver.render(makeProps({ onClose }));

      const addInput = requireTextInputByLabel(tree, tVi('meetings.admin.glossary.addLabel'));
      (addInput.props['onChangeText'] as (v: string) => void)('Offline Draft');
      tree = driver.flush();

      runtimeHarness.sessionState = {
        status: 'active',
        serverUrl: SERVER,
        orgSlug: ORG_A,
        readOnly: true,
      };
      runtimeHarness.emitSessionChange();
      tree = driver.flush();

      expect(onClose).not.toHaveBeenCalled();
      expect(
        requireTextInputByLabel(tree, tVi('meetings.admin.glossary.addLabel')).props['value'],
      ).toBe('');
    });
  });

  describe('4. Single-shot revokedRef latch in handleScopeRevoked', () => {
    it('fires clearScope, onScopeRevoked, and onClose at most once across concurrent admin query failures, then resets on reopen/scope change', async () => {
      const onClose = vi.fn();
      const onScopeRevoked = vi.fn();
      const props = makeProps({ onClose, onScopeRevoked });
      const driver = createModalDriver();
      driver.render(props);

      const dGlossary = createDeferred<{ ok: false; reason: 'auth' }>();
      const dLinks = createDeferred<{ ok: false; reason: 'module-disabled' }>();
      const dSettings = createDeferred<{ ok: false; reason: 'auth' }>();
      const dTemplates = createDeferred<{ ok: false; reason: 'module-disabled' }>();
      actionsMock.loadOrgGlossaryTerms.mockReturnValueOnce(dGlossary.promise);
      actionsMock.loadOrgMinutesLinksGovernance.mockReturnValueOnce(dLinks.promise);
      actionsMock.loadOrgSettingsGovernance.mockReturnValueOnce(dSettings.promise);
      actionsMock.loadOrgAdminTemplates.mockReturnValueOnce(dTemplates.promise);

      const ac = new AbortController();
      const p1 = requireQuery('glossary').queryFn({ signal: ac.signal });
      const p2 = requireQuery('org-minutes-links').queryFn({ signal: ac.signal });
      const p3 = requireQuery('org-settings').queryFn({ signal: ac.signal });
      const p4 = requireQuery('admin-templates').queryFn({ signal: ac.signal });

      dGlossary.resolve({ ok: false, reason: 'auth' });
      dLinks.resolve({ ok: false, reason: 'module-disabled' });
      dSettings.resolve({ ok: false, reason: 'auth' });
      dTemplates.resolve({ ok: false, reason: 'module-disabled' });

      await Promise.allSettled([p1, p2, p3, p4]);
      await driver.settle();

      expect(runtimeHarness.clearScope).toHaveBeenCalledTimes(1);
      expect(onScopeRevoked).toHaveBeenCalledTimes(1);
      expect(onScopeRevoked).toHaveBeenCalledWith('auth');
      expect(onClose).toHaveBeenCalledTimes(1);

      // Closing the modal does NOT reset revokedRef while closed
      driver.render({ ...props, visible: false });
      actionsMock.loadOrgGlossaryTerms.mockResolvedValueOnce({ ok: false, reason: 'auth' });
      await expect(requireQuery('glossary').queryFn({ signal: ac.signal })).rejects.toThrow('auth');
      expect(onScopeRevoked).toHaveBeenCalledTimes(1);

      // Reopening the modal resets revokedRef so a new revocation fires once
      driver.render({ ...props, visible: true });
      actionsMock.loadOrgGlossaryTerms.mockResolvedValueOnce({
        ok: false,
        reason: 'module-disabled',
      });
      await expect(requireQuery('glossary').queryFn({ signal: ac.signal })).rejects.toThrow(
        'module-disabled',
      );
      expect(runtimeHarness.clearScope).toHaveBeenCalledTimes(2);
      expect(onScopeRevoked).toHaveBeenCalledTimes(2);
      expect(onScopeRevoked).toHaveBeenLastCalledWith('module-disabled');
      expect(onClose).toHaveBeenCalledTimes(2);

      // Changing scope while visible also resets revokedRef
      runtimeHarness.sessionState = {
        status: 'active',
        serverUrl: SERVER,
        orgSlug: ORG_B,
      };
      driver.render({ ...props, visible: true, orgSlug: ORG_B });
      actionsMock.loadOrgGlossaryTerms.mockResolvedValueOnce({ ok: false, reason: 'auth' });
      await expect(requireQuery('glossary').queryFn({ signal: ac.signal })).rejects.toThrow('auth');
      expect(onScopeRevoked).toHaveBeenCalledTimes(3);
    });

    it('treats FORBIDDEN as adminForbidden banner instead of scope revocation', async () => {
      const onClose = vi.fn();
      const onScopeRevoked = vi.fn();
      const driver = createModalDriver();
      driver.render(makeProps({ onClose, onScopeRevoked }));

      actionsMock.loadOrgGlossaryTerms.mockResolvedValueOnce({
        ok: false,
        reason: 'auth',
        code: 'FORBIDDEN',
      });
      const ac = new AbortController();
      await expect(requireQuery('glossary').queryFn({ signal: ac.signal })).rejects.toThrow('auth');
      const tree = await driver.settle();

      expect(onScopeRevoked).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(collectText(tree)).toContain(tVi('meetings.admin.forbiddenBanner'));
    });
  });

  describe('5. Safe date/text sanitization, clamped progressbar, and Banner a11y', () => {
    it('validates ISO timestamps strictly in formatAdminDateTime and never leaks raw untrusted input', () => {
      const validVi = formatAdminDateTime('2026-12-18T05:00:00.000Z', 'vi');
      expect(validVi).not.toBe('-');
      expect(validVi).toContain('2026');

      const validLeap = formatAdminDateTime('2024-02-29T12:30:00.123456+07:00', 'en');
      expect(validLeap).not.toBe('-');
      expect(validLeap).toContain('2024');

      const invalidInputs = [
        '',
        'not-a-date',
        '2026-12-18',
        '2026-12-18T05:00:00',
        '2026-02-29T05:00:00Z',
        '2026-04-31T05:00:00Z',
        '2026-12-18T25:00:00Z',
        '2026-12-18T05:00:00+25:00',
        '2026-12-18T05:00:00+07:60',
        '0050-01-01T00:00:00Z',
        '<script>\u202Ebad\u0007\uD800',
        '2026-12-18T05:00:00Z\u202E',
        '\n2026-12-18T05:00:00Z',
      ];
      for (const bad of invalidInputs) {
        expect(formatAdminDateTime(bad, 'vi'), `invalid vi: ${JSON.stringify(bad)}`).toBe('-');
        expect(formatAdminDateTime(bad, 'en'), `invalid en: ${JSON.stringify(bad)}`).toBe('-');
      }
    });

    it('strips C0/C1 controls, bidi/zero-width/format chars, Unicode Tags, and lone UTF-16 surrogates from rendered strings', () => {
      const dirty = `Họp\u0007\u009F\u202E\u200B\uFEFF\u{E0041}\uD800 quý\uDC00\n2026`;
      expect(sanitizeAdminDisplayText(dirty)).toBe('Họp quý 2026');
      // Preserves valid astral emoji surrogate pair
      expect(sanitizeAdminDisplayText('Ludy 🚀\u202E')).toBe('Ludy 🚀');

      queryHarness.states.glossary.data = {
        terms: [
          makeGlossaryTerm({
            id: TERM_1,
            term: `Ludy\u202E\u0007\u{E0042}\uD800 OS`,
          }),
        ],
      };
      queryHarness.states['org-minutes-links'].data = {
        enabled: true,
        items: [
          makeOrgLink({
            id: LINK_1,
            meetingTitle: `Họp\u202E\u0000\uFEFF\u{E0043}\uDC00 quý`,
            createdByName: `Minh\u200B\u009F\u2066\uD800 An`,
            createdAt: 'not-a-valid-iso\u202E',
            expiresAt: '2026-02-29T00:00:00Z',
            firstViewedAt: '2026-04-31T00:00:00Z',
          }),
        ],
      };

      const driver = createModalDriver();
      let tree = driver.render(makeProps());

      const glossaryTexts = collectText(tree).join(' ');
      expect(glossaryTexts).toContain('Ludy OS');
      expect(glossaryTexts).not.toMatch(/[\p{Cc}\p{Cf}\u{e0000}-\u{e007f}]/u);
      expect(glossaryTexts).not.toContain('\uD800');

      // Switch to Links tab and verify meetingTitle, createdByName, and invalid dates
      const linksTab = requireButton(
        tree,
        stubComponents.ChoiceChip,
        tVi('meetings.admin.tabLinks', { count: '1' }),
      );
      (linksTab.props['onPress'] as () => void)();
      tree = driver.flush();

      const linksTexts = collectText(tree).join(' ');
      expect(linksTexts).toContain('Họp quý');
      expect(linksTexts).toContain('Minh An');
      expect(linksTexts).not.toContain('not-a-valid-iso');
      expect(linksTexts).not.toContain('2026-02-29');
      expect(linksTexts).not.toContain('2026-04-31');
      expect(linksTexts).not.toMatch(/[\p{Cc}\p{Cf}\u{e0000}-\u{e007f}]/u);
      expect(linksTexts).not.toContain('\uD800');
      expect(linksTexts).not.toContain('\uDC00');
    });

    it('clamps glossary progressbar accessibilityValue.now to [0, GLOSSARY_TERMS_MAX] and exposes live-region/alert Banner containers', () => {
      expect(clampGlossaryCapacityNow(-10)).toBe(0);
      expect(clampGlossaryCapacityNow(Number.NaN)).toBe(0);
      expect(clampGlossaryCapacityNow(0)).toBe(0);
      expect(clampGlossaryCapacityNow(25.8)).toBe(25);
      expect(clampGlossaryCapacityNow(GLOSSARY_TERMS_MAX + 25)).toBe(GLOSSARY_TERMS_MAX);

      // Over-limit list (75 terms > 60 max) clamps accessibilityValue.now to 60 and width to 100%
      const overLimitTerms: GlossaryTermView[] = Array.from({ length: GLOSSARY_TERMS_MAX + 15 }, (_, idx) =>
        makeGlossaryTerm({
          id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
          term: `Thuật ngữ ${idx + 1}`,
        }),
      );
      queryHarness.states.glossary.data = { terms: overLimitTerms };

      const driver = createModalDriver();
      let tree = driver.render(makeProps({ isReadOnly: true }));

      const progressbars = findElements(
        tree,
        (el) => el.type === stubComponents.View && el.props['accessibilityRole'] === 'progressbar',
      );
      expect(progressbars).toHaveLength(1);
      expect(progressbars[0]!.props['accessibilityValue']).toEqual({
        min: 0,
        max: GLOSSARY_TERMS_MAX,
        now: GLOSSARY_TERMS_MAX,
      });

      // Verify offline + privacy + limit-reached status banners have live-region="polite" wrapper
      const politeBannerWrappers = findElements(
        tree,
        (el) =>
          el.type === stubComponents.View &&
          el.props['accessibilityLiveRegion'] === 'polite' &&
          findElementsByType(el.props['children'] as ReactNode, stubComponents.Banner).length > 0,
      );
      expect(politeBannerWrappers.length).toBeGreaterThanOrEqual(3);

      // Verify error query banners expose accessibilityRole="alert" and accessibilityLiveRegion="polite"
      resetHarness();
      queryHarness.states.glossary.isError = true;
      queryHarness.states.glossary.error = Object.assign(new Error('network'), {
        reason: 'network' as const,
      });
      const errDriver = createModalDriver();
      tree = errDriver.render(makeProps());
      const alertBannerWrappers = findElements(
        tree,
        (el) =>
          el.type === stubComponents.View &&
          el.props['accessibilityRole'] === 'alert' &&
          el.props['accessibilityLiveRegion'] === 'polite' &&
          findElementsByType(el.props['children'] as ReactNode, stubComponents.Banner).length > 0,
      );
      expect(alertBannerWrappers.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('6. Role gate and source hygiene', () => {
    it('returns null and registers zero RPCs for member and viewer roles', () => {
      for (const role of ['member', 'viewer'] as const) {
        resetHarness();
        const driver = createModalDriver();
        const tree = driver.render(makeProps({ role }));
        expect(tree).toBeNull();
        expect(requireQuery('glossary').enabled).toBe(false);
        expect(requireQuery('org-minutes-links').enabled).toBe(false);
        expect(requireQuery('org-settings').enabled).toBe(false);
        expect(requireQuery('admin-templates').enabled).toBe(false);
      }
    });

    it('keeps MeetingsOrgAdminModal free of raw session.reportKernelError wrappers, em dashes, and coworker chat UI', () => {
      const modalSrc = readFileSync(
        join(MOBILE_ROOT, 'src/screens/meetings/MeetingsOrgAdminModal.tsx'),
        'utf8',
      );
      expect(modalSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(modalSrc).not.toContain('\u2014');
      expect(modalSrc).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
      // Exactly one session.reportKernelError call, inside createFencedKernelErrorHandler
      expect(modalSrc.match(/session\.reportKernelError\(/g)?.length).toBe(1);
      // Zero legacy lenient `bound === null || bound === userId` checks
      expect(modalSrc).not.toContain('bound === null || bound === userId');
    });
  });
});
