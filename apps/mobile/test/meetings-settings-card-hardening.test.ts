// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Mobile MeetingSettingsCard hardening (#11223):
// (1) Epoch-, scope-, mount-, signal-, and sequence-fenced onKernelError across all 6 call sites,
// (2) Fail-closed non-empty trimmed userId binding across guards, query gate, and mutations,
// (3) React Query ['meetings', 'org-templates', ...] cancel + remove cache purge on scope switch,
//     revocation, and unmount,
// (4) Org-templates Retry button synchronous ref lock + isFetching disabled state and distinct
//     offline / rate-limited error messages,
// (5) Self-contained Hermes-safe UTF-16 code-unit sanitization and bounding for meetingTitle,
//     tpl.name, and displayName in Alerts, accessibilityLabels, and feedback banners,
// (6) Accessibility labels on saving ActivityIndicators and live-region/alert roles on feedback
//     Banner containers while preserving >= 44 px touch targets.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
import type { MinutesTemplateView, OrgMemberSummary } from '../src/screens/meetings/model.ts';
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

interface RegisteredOrgTemplatesQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
}

interface MockOrgTemplatesQueryState {
  data: MinutesTemplateView[] | undefined;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  error:
    | (Error & {
        reason?: MeetingActionFailureReason;
        retryAfterSeconds?: number | null;
        epoch?: number;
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
      serverUrl: 'https://ludy.example',
      orgSlug: 'org-alpha',
    } as SessionState,
    boundUserId: '00000000-0000-4000-8000-000000000101' as string | null,
    listeners,
    reportKernelError: vi.fn(),
    client: {} as LudyClient,
    clientFor: vi.fn(() => runtimeHarness.client),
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
  registered: null as RegisteredOrgTemplatesQuery | null,
  state: {
    data: undefined as MinutesTemplateView[] | undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  } as MockOrgTemplatesQueryState,
}));

const stubComponents = vi.hoisted(() => {
  const ActivityIndicator = (props: Record<string, unknown>) => props;
  const View = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const Pressable = (props: Record<string, unknown>) => props;
  const Badge = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const DangerButton = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const SectionHeading = (props: Record<string, unknown>) => props;
  return {
    ActivityIndicator,
    View,
    Text,
    Pressable,
    Badge,
    Banner,
    Body,
    DangerButton,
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
  View: stubComponents.View,
}));

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator: makeTranslator } = await import('../src/i18n.ts');
  const translate = makeTranslator('vi');
  return {
    clientFor: () => runtimeHarness.clientFor(),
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
  DangerButton: stubComponents.DangerButton,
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
  MAX_SETTINGS_DISPLAY_NAME_LENGTH,
  MAX_SETTINGS_TEMPLATE_NAME_LENGTH,
  MAX_SETTINGS_TITLE_LENGTH,
  MeetingSettingsCard,
  dispatchFencedKernelError,
  formatOrgTemplatesErrorMessage,
  isStrictlyBoundMeetingUser,
  sanitizeRetryAfterSeconds,
  sanitizeSettingsDisplayText,
} = await import('../src/screens/meetings/MeetingSettingsCard.tsx');

type SettingsCardProps = Parameters<typeof MeetingSettingsCard>[0];
const t = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_RECORDER = '00000000-0000-4000-8000-000000000101';
const USER_MEMBER_1 = '00000000-0000-4000-8000-000000000102';
const USER_MEMBER_2 = '00000000-0000-4000-8000-000000000103';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const TEMPLATE_1 = '00000000-0000-4000-8000-000000000301';

function makeAuth401Error(message = 'Session expired'): Error & { status: number; code: string } {
  return Object.assign(new Error(message), { status: 401, code: 'UNAUTHENTICATED' });
}

function makeTemplateView(over: Partial<MinutesTemplateView> = {}): MinutesTemplateView {
  return {
    id: TEMPLATE_1,
    name: 'Biên bản họp bán hàng',
    sections: [{ key: 's1', title: 'Tóm tắt', hint: 'Chính' }],
    archived: false,
    createdAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2026-12-01T08:00:00.000Z',
    ...over,
  };
}

function makeOrgMembers(over?: OrgMemberSummary[]): OrgMemberSummary[] {
  return (
    over ?? [
      { userId: USER_RECORDER, displayName: 'An Nguyen', email: 'an@example.test', role: 'owner' },
      { userId: USER_MEMBER_1, displayName: 'Binh Tran', email: 'binh@example.test', role: 'member' },
      { userId: USER_MEMBER_2, displayName: 'Chi Le', email: 'chi@example.test', role: 'member' },
    ]
  );
}

function makeFakeSettingsClient(
  overrides: Partial<{
    listTemplates: () => Promise<{ templates: MinutesTemplateView[] }>;
    setTemplate: (input: Record<string, unknown>) => Promise<{ meetingId: string; summaryTemplate: string }>;
    addReader: (input: { meetingId: string; userId: string }) => Promise<{ meetingId: string; userId: string }>;
    removeReader: (input: { meetingId: string; userId: string }) => Promise<{ meetingId: string; userId: string }>;
    deleteMeeting: (input: { meetingId: string }) => Promise<{ meetingId: string; shredded: boolean }>;
  }> = {},
): LudyClient {
  return {
    meetings: {
      template: {
        list: overrides.listTemplates ?? (async () => ({ templates: [makeTemplateView()] })),
      },
      setTemplate:
        overrides.setTemplate ??
        (async (input: Record<string, unknown>) => ({
          meetingId: String(input['meetingId']),
          summaryTemplate: String(input['summaryTemplate']),
        })),
      readers: {
        add: overrides.addReader ?? (async (input: { meetingId: string; userId: string }) => input),
        remove: overrides.removeReader ?? (async (input: { meetingId: string; userId: string }) => input),
      },
      delete:
        overrides.deleteMeeting ??
        (async (input: { meetingId: string }) => ({ meetingId: input.meetingId, shredded: true })),
    },
  } as unknown as LudyClient;
}

function makeSettingsCardProps(overrides: Partial<SettingsCardProps> = {}): SettingsCardProps {
  return {
    meetingId: MEETING_1,
    meetingTitle: 'Họp giao ban tuần 51',
    visibility: 'attendees',
    summaryTemplate: 'general',
    minutesTemplate: null,
    recorderUserId: USER_RECORDER,
    readers: [USER_MEMBER_1],
    orgMembers: makeOrgMembers(),
    orgMembersLoading: false,
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_RECORDER,
    role: 'owner',
    isRecorder: true,
    isReadOnly: false,
    isDetailPending: false,
    hasLiveDetail: true,
    onRefreshMeeting: vi.fn(async () => true),
    onMeetingDeleted: vi.fn(async () => undefined),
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

function findButtonByA11y(
  node: ReactNode,
  component: unknown,
  accessibilityLabel: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, component).find(
    (el) => el.props['accessibilityLabel'] === accessibilityLabel,
  );
}

function findButtonByLabel(
  node: ReactNode,
  component: unknown,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, component).find((el) => el.props['label'] === label);
}

function findBodyText(node: ReactNode, text: string): boolean {
  return findElementsByType(node, stubComponents.Body).some((el) => el.props['children'] === text);
}

function createSettingsCardDriver() {
  let latestProps: SettingsCardProps | null = null;
  let latestTree: ReactNode = null;

  function renderOnce(props: SettingsCardProps): ReactNode {
    latestProps = props;
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
    const tree = MeetingSettingsCard(props);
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

  function render(props: SettingsCardProps): ReactNode {
    let tree = renderOnce(props);
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      tree = renderOnce(props);
    }
    if (safety >= 25) {
      throw new Error('MeetingSettingsCard exceeded render convergence limit');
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

function resetCardHarness(client?: LudyClient) {
  queryHarness.qc?.clear();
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
  runtimeHarness.boundUserId = USER_RECORDER;
  runtimeHarness.listeners.clear();
  runtimeHarness.reportKernelError.mockReset();
  runtimeHarness.client = client ?? makeFakeSettingsClient();
  runtimeHarness.clientFor.mockClear();

  alertHarness.calls = [];
  alertHarness.alert.mockClear();

  queryHarness.qc = new QueryClient();
  queryHarness.registered = null;
  queryHarness.state = {
    data: [makeTemplateView()],
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  };
}

describe('MeetingSettingsCard static Hermes & hardening source guards (#11223)', () => {
  it('contains zero Hermes-unsafe regexes, zero hermes-unicode imports, zero raw onKernelError calls, and full SPDX/a11y hygiene', () => {
    const src = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingSettingsCard.tsx'),
      'utf8',
    );
    expect(src.split('\n')[0]).toBe('// SPDX-License-Identifier: AGPL-3.0-only');

    const forbiddenHermesTokens = [
      `\\${'p'}{`,
      `\\${'P'}{`,
      `(?<${'='}`,
      `(?<${'!'}`,
    ] as const;
    for (const token of forbiddenHermesTokens) {
      expect(src, `MeetingSettingsCard.tsx must not contain ${token}`).not.toContain(token);
    }

    expect(src).not.toContain('hermes-unicode');
    expect(src).not.toContain('\u2014');
    expect(src).not.toContain('\u2013');
    expect(src).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
    expect(src).not.toContain('ownerDelete');
    expect(src).not.toContain('(bound === null || bound === userId)');
    expect(src).not.toMatch(/onKernelError:\s*\(err\)\s*=>\s*void\s+session\.reportKernelError/);
    expect(src.match(/reportFencedKernelError\(/g)?.length ?? 0).toBeGreaterThanOrEqual(7);
    expect(src).toContain('qc.cancelQueries(');
    expect(src).toContain('qc.removeQueries(');
    expect(src).toContain('accessibilityLiveRegion="polite"');
    expect(src).toContain('accessibilityRole="alert"');
    expect(src).toContain('minHeight: 48');
  });
});

describe('MeetingSettingsCard pure hardening helpers (#11223)', () => {
  it('enforces strict fail-closed userId binding', () => {
    expect(isStrictlyBoundMeetingUser(USER_RECORDER, USER_RECORDER)).toBe(true);
    expect(isStrictlyBoundMeetingUser(null, USER_RECORDER)).toBe(false);
    expect(isStrictlyBoundMeetingUser(undefined, USER_RECORDER)).toBe(false);
    expect(isStrictlyBoundMeetingUser(USER_RECORDER, null)).toBe(false);
    expect(isStrictlyBoundMeetingUser(USER_RECORDER, undefined)).toBe(false);
    expect(isStrictlyBoundMeetingUser('', '')).toBe(false);
    expect(isStrictlyBoundMeetingUser('   ', '   ')).toBe(false);
    expect(isStrictlyBoundMeetingUser(USER_MEMBER_1, USER_RECORDER)).toBe(false);
    expect(isStrictlyBoundMeetingUser(` ${USER_RECORDER}`, USER_RECORDER)).toBe(false);
  });

  it('fences kernel-error dispatch on mount, scope, abort, request sequence, and tenant epoch', () => {
    const report = vi.fn();
    const err = makeAuth401Error();

    expect(
      dispatchFencedKernelError(
        {
          mounted: true,
          currentScope: 'scope-a',
          activeScope: 'scope-a',
          aborted: false,
          currentRequestSeq: 3,
          expectedRequestSeq: 3,
          isSameTenantSessionEpoch: true,
        },
        report,
        err,
      ),
    ).toBe(true);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(err);

    report.mockClear();
    const blockedCases = [
      { mounted: false, currentScope: 'scope-a', activeScope: 'scope-a', isSameTenantSessionEpoch: true },
      { mounted: true, currentScope: 'scope-b', activeScope: 'scope-a', isSameTenantSessionEpoch: true },
      { mounted: true, currentScope: 'scope-a', activeScope: 'scope-a', aborted: true, isSameTenantSessionEpoch: true },
      {
        mounted: true,
        currentScope: 'scope-a',
        activeScope: 'scope-a',
        currentRequestSeq: 4,
        expectedRequestSeq: 3,
        isSameTenantSessionEpoch: true,
      },
      { mounted: true, currentScope: 'scope-a', activeScope: 'scope-a', isSameTenantSessionEpoch: false },
    ];
    for (const check of blockedCases) {
      expect(dispatchFencedKernelError(check, report, err)).toBe(false);
    }
    expect(report).not.toHaveBeenCalled();
  });

  it('sanitizes retryAfterSeconds and formats distinct offline, rate-limited, and generic org-template errors', () => {
    expect(sanitizeRetryAfterSeconds(12)).toBe(12);
    expect(sanitizeRetryAfterSeconds(1.2)).toBe(2);
    expect(sanitizeRetryAfterSeconds(0)).toBeNull();
    expect(sanitizeRetryAfterSeconds(-4)).toBeNull();
    expect(sanitizeRetryAfterSeconds(Number.NaN)).toBeNull();
    expect(sanitizeRetryAfterSeconds(Number.POSITIVE_INFINITY)).toBeNull();
    expect(sanitizeRetryAfterSeconds('12')).toBeNull();

    expect(formatOrgTemplatesErrorMessage({ reason: 'offline' }, t)).toBe(
      t('meetings.detail.settings.offlineNote'),
    );
    expect(
      formatOrgTemplatesErrorMessage({ reason: 'rate-limited', retryAfterSeconds: 29.2 }, t),
    ).toBe(t('meetings.detail.error.rateLimitedWait', { seconds: '30' }));
    expect(
      formatOrgTemplatesErrorMessage({ reason: 'rate-limited', retryAfterSeconds: null }, t),
    ).toBe(t('meetings.detail.error.rateLimited'));
    expect(
      formatOrgTemplatesErrorMessage({ reason: 'rate-limited', retryAfterSeconds: Number.NaN }, t),
    ).toBe(t('meetings.detail.error.rateLimited'));
    expect(formatOrgTemplatesErrorMessage({ reason: 'refused' }, t)).toBe(
      t('meetings.detail.settings.template.loadOrgError'),
    );
    expect(formatOrgTemplatesErrorMessage(null, t)).toBe(
      t('meetings.detail.settings.template.loadOrgError'),
    );
  });

  it('sanitizes and bounds dynamic display strings safely under Hermes UTF-16 rules', () => {
    // NFD Vietnamese diacritics normalized to NFC and control/bidi/tag/lone-surrogate scrubbed.
    // Note: \udc00\ud83d places a lone low surrogate before a lone high surrogate (never a valid pair).
    const nfd = 'Ho\u0323p\t\r\n\u202eBie\u0302n ba\u0309n\u0007\u00ad\u200b\u{e0041}\udc00\ud83d\u2028\ufeff';
    expect(sanitizeSettingsDisplayText(nfd, MAX_SETTINGS_TITLE_LENGTH, 'Fallback')).toBe(
      'Họp Biên bản',
    );

    // Valid astral emoji preserved without splitting surrogate pairs at truncation boundary.
    const emojis = '📅'.repeat(15);
    const boundedEmoji = sanitizeSettingsDisplayText(emojis, 10, 'Fallback');
    expect(Array.from(boundedEmoji)).toHaveLength(10);
    expect(boundedEmoji).toBe('📅'.repeat(10));

    // Overlong title capped cleanly to maxCodePoints.
    const longTitle = 'A'.repeat(MAX_SETTINGS_TITLE_LENGTH + 80);
    expect(
      Array.from(sanitizeSettingsDisplayText(longTitle, MAX_SETTINGS_TITLE_LENGTH, 'Fallback')),
    ).toHaveLength(MAX_SETTINGS_TITLE_LENGTH);

    // Invisible-only / control-only / lone-surrogate-only / non-string inputs return fallback.
    expect(
      sanitizeSettingsDisplayText('\u200b\u202e\u2800\u3164\ufe0f\ud83d\u200b\udc00\u{e0042}', 50, 'Ẩn danh'),
    ).toBe('Ẩn danh');
    expect(sanitizeSettingsDisplayText(null, 50, 'Ẩn danh')).toBe('Ẩn danh');
    expect(sanitizeSettingsDisplayText('', 50, 'Ẩn danh')).toBe('Ẩn danh');
  });
});

describe('MeetingSettingsCard component hardening regressions (#11223)', () => {
  let activeDriver: ReturnType<typeof createSettingsCardDriver> | null = null;
  let unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };

  beforeEach(() => {
    unhandledRejections = [];
    process.on('unhandledRejection', onUnhandledRejection);
    resetCardHarness();
  });

  afterEach(async () => {
    activeDriver?.unmount();
    activeDriver = null;
    await new Promise((resolve) => setTimeout(resolve, 0));
    process.off('unhandledRejection', onUnhandledRejection);
    expect(unhandledRejections).toEqual([]);
  });

  it('fences all 6 onKernelError callbacks against late 401 after unmount, scope switch, abort, epoch bump, and superseded seq', async () => {
    const listDeferred = createDeferred<{ templates: MinutesTemplateView[] }>();
    const builtInDeferred = createDeferred<{ meetingId: string; summaryTemplate: string }>();
    const customDeferred = createDeferred<{ meetingId: string; summaryTemplate: string }>();
    const addDeferred = createDeferred<{ meetingId: string; userId: string }>();
    const removeDeferred = createDeferred<{ meetingId: string; userId: string }>();
    const deleteDeferred = createDeferred<{ meetingId: string; shredded: boolean }>();

    resetCardHarness(
      makeFakeSettingsClient({
        listTemplates: () => listDeferred.promise,
        setTemplate: (input) =>
          input['summaryTemplate'] === 'custom' ? customDeferred.promise : builtInDeferred.promise,
        addReader: () => addDeferred.promise,
        removeReader: () => removeDeferred.promise,
        deleteMeeting: () => deleteDeferred.promise,
      }),
    );

    const driver = createSettingsCardDriver();
    activeDriver = driver;
    const props = makeSettingsCardProps();
    driver.render(props);

    // 1) orgTemplatesQuery: aborted signal suppresses late 401 reportKernelError.
    const abortController = new AbortController();
    const qPromise = queryHarness.registered!.queryFn({ signal: abortController.signal });
    abortController.abort();
    listDeferred.reject(makeAuth401Error('late-org-templates-401'));
    await expect(qPromise).rejects.toThrow('stale-session');
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    // 2) Built-in template switch: late 401 after scope switch is suppressed.
    const changeTemplateA11y = t('meetings.detail.settings.template.changeA11y', {
      name: t('meetings.record.template.general'),
    });
    (findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, changeTemplateA11y)!.props[
      'onPress'
    ] as () => void)();
    driver.flushDirty();
    (findButtonByA11y(
      driver.tree(),
      stubComponents.Pressable,
      t('meetings.detail.settings.template.selectA11y', {
        name: t('meetings.record.template.briefing'),
      }),
    )!.props['onPress'] as () => void)();
    driver.flushDirty();

    driver.render(makeSettingsCardProps({ meetingId: MEETING_2 }));
    builtInDeferred.reject(makeAuth401Error('late-builtin-401'));
    await driver.settle();
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    // 3) Custom org template switch: late 401 after epoch bump is suppressed.
    (findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, changeTemplateA11y)!.props[
      'onPress'
    ] as () => void)();
    driver.flushDirty();
    (findButtonByA11y(
      driver.tree(),
      stubComponents.Pressable,
      t('meetings.detail.settings.template.selectA11y', { name: 'Biên bản họp bán hàng' }),
    )!.props['onPress'] as () => void)();
    driver.flushDirty();

    runtimeHarness.epoch = 2;
    customDeferred.reject(makeAuth401Error('late-custom-401'));
    await driver.settle();
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    // 4) Add reader: late 401 after boundUserId switch is suppressed.
    driver.render(makeSettingsCardProps({ meetingId: MEETING_1 }));
    (findButtonByA11y(
      driver.tree(),
      stubComponents.SecondaryButton,
      t('meetings.detail.settings.readers.addA11y'),
    )!.props['onPress'] as () => void)();
    driver.flushDirty();
    (findButtonByA11y(
      driver.tree(),
      stubComponents.Pressable,
      t('meetings.detail.settings.readers.addCandidateA11y', { name: 'Chi Le' }),
    )!.props['onPress'] as () => void)();
    driver.flushDirty();

    runtimeHarness.boundUserId = USER_MEMBER_1;
    addDeferred.reject(makeAuth401Error('late-add-reader-401'));
    await driver.settle();
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    // 5) Remove reader: late 401 after session revocation + recovery (superseded seq) is suppressed.
    runtimeHarness.boundUserId = USER_RECORDER;
    driver.render(makeSettingsCardProps({ meetingId: MEETING_1 }));
    (findButtonByA11y(
      driver.tree(),
      stubComponents.SecondaryButton,
      t('meetings.detail.settings.readers.removeA11y', { name: 'Binh Tran' }),
    )!.props['onPress'] as () => void)();
    alertHarness.calls.at(-1)?.buttons[1]?.onPress?.();
    driver.flushDirty();

    runtimeHarness.sessionState = { status: 'locked', serverUrl: SERVER };
    runtimeHarness.emitSessionChange();
    driver.flushDirty();
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    runtimeHarness.emitSessionChange();
    driver.flushDirty();

    removeDeferred.reject(makeAuth401Error('late-remove-reader-401'));
    await driver.settle();
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    // 6) Delete meeting: late 401 after unmount is suppressed.
    (findButtonByA11y(
      driver.tree(),
      stubComponents.DangerButton,
      t('meetings.detail.settings.delete.buttonA11y', { title: props.meetingTitle }),
    )!.props['onPress'] as () => void)();
    alertHarness.calls.at(-1)?.buttons[1]?.onPress?.();
    driver.flushDirty();

    driver.unmount();
    deleteDeferred.reject(makeAuth401Error('late-delete-401'));
    await Promise.resolve();
    await Promise.resolve();
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
  });

  it('still forwards live same-tenant 401 errors through reportFencedKernelError', async () => {
    const authErr = makeAuth401Error('live-401');
    resetCardHarness(
      makeFakeSettingsClient({
        listTemplates: async () => {
          throw authErr;
        },
        setTemplate: async () => {
          throw authErr;
        },
      }),
    );

    const driver = createSettingsCardDriver();
    activeDriver = driver;
    driver.render(makeSettingsCardProps());

    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('auth');
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
    expect(runtimeHarness.reportKernelError).toHaveBeenLastCalledWith(authErr);

    const changeTemplateA11y = t('meetings.detail.settings.template.changeA11y', {
      name: t('meetings.record.template.general'),
    });
    (findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, changeTemplateA11y)!.props[
      'onPress'
    ] as () => void)();
    driver.flushDirty();
    (findButtonByA11y(
      driver.tree(),
      stubComponents.Pressable,
      t('meetings.detail.settings.template.selectA11y', {
        name: t('meetings.record.template.briefing'),
      }),
    )!.props['onPress'] as () => void)();
    await driver.settle();

    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(2);
    expect(runtimeHarness.reportKernelError).toHaveBeenLastCalledWith(authErr);
  });

  it('enforces fail-closed userId binding when boundUserId is null or userId is empty/whitespace', async () => {
    const listSpy = vi.fn(async () => ({ templates: [makeTemplateView()] }));
    const setTemplateSpy = vi.fn(async (input: Record<string, unknown>) => ({
      meetingId: String(input['meetingId']),
      summaryTemplate: String(input['summaryTemplate']),
    }));
    resetCardHarness(
      makeFakeSettingsClient({
        listTemplates: listSpy,
        setTemplate: setTemplateSpy,
      }),
    );

    // boundUserId = null MUST fail closed (never fail open).
    runtimeHarness.boundUserId = null;
    const driver = createSettingsCardDriver();
    activeDriver = driver;
    driver.render(makeSettingsCardProps());

    const changeTemplateA11y = t('meetings.detail.settings.template.changeA11y', {
      name: t('meetings.record.template.general'),
    });
    (findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, changeTemplateA11y)!.props[
      'onPress'
    ] as () => void)();
    driver.flushDirty();

    expect(queryHarness.registered?.enabled).toBe(false);
    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    expect(listSpy).not.toHaveBeenCalled();

    // Built-in template click also fails closed without invoking API.
    (findButtonByA11y(
      driver.tree(),
      stubComponents.Pressable,
      t('meetings.detail.settings.template.selectA11y', {
        name: t('meetings.record.template.briefing'),
      }),
    )!.props['onPress'] as () => void)();
    await driver.settle();
    expect(setTemplateSpy).not.toHaveBeenCalled();

    // Whitespace userId with matching whitespace boundUserId also fails closed.
    runtimeHarness.boundUserId = '   ';
    driver.render(makeSettingsCardProps({ userId: '   ' }));
    expect(queryHarness.registered?.enabled).toBe(false);
    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    expect(listSpy).not.toHaveBeenCalled();

    // Once session binds to matching non-empty userId and notifies listeners, query enables cleanly.
    driver.render(makeSettingsCardProps({ userId: USER_RECORDER }));
    (findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, changeTemplateA11y)!.props[
      'onPress'
    ] as () => void)();
    driver.flushDirty();
    expect(queryHarness.registered?.enabled).toBe(false);

    runtimeHarness.boundUserId = USER_RECORDER;
    runtimeHarness.emitSessionChange();
    driver.flushDirty();
    expect(queryHarness.registered?.enabled).toBe(true);
  });

  it('cancels and removes org-templates React Query cache on scope switch, revocation, query auth error, and unmount', async () => {
    const driver = createSettingsCardDriver();
    activeDriver = driver;
    const cancelSpy = vi.spyOn(queryHarness.qc, 'cancelQueries');
    const removeSpy = vi.spyOn(queryHarness.qc, 'removeQueries');

    const keyOrgA = ['meetings', 'org-templates', SERVER, ORG_A, USER_RECORDER] as const;
    const keyOrgB = ['meetings', 'org-templates', SERVER, ORG_B, USER_RECORDER] as const;
    queryHarness.qc.setQueryData(keyOrgA, [makeTemplateView({ name: 'Org A Template' })]);

    driver.render(makeSettingsCardProps({ orgSlug: ORG_A }));
    expect(queryHarness.qc.getQueryData(keyOrgA)).toBeDefined();

    // 1) Scope switch ORG_A -> ORG_B cancels and purges ORG_A cache.
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    driver.render(makeSettingsCardProps({ orgSlug: ORG_B }));
    expect(cancelSpy).toHaveBeenCalledWith({ queryKey: keyOrgA, exact: true });
    expect(removeSpy).toHaveBeenCalledWith({ queryKey: keyOrgA, exact: true });
    expect(queryHarness.qc.getQueryData(keyOrgA)).toBeUndefined();

    // 2) Session revocation via session.subscribe cancels and purges ORG_B cache.
    cancelSpy.mockClear();
    removeSpy.mockClear();
    queryHarness.qc.setQueryData(keyOrgB, [makeTemplateView({ name: 'Org B Template' })]);
    runtimeHarness.sessionState = { status: 'locked', serverUrl: SERVER };
    runtimeHarness.emitSessionChange();
    driver.flushDirty();
    expect(cancelSpy).toHaveBeenCalledWith({ queryKey: keyOrgB, exact: true });
    expect(removeSpy).toHaveBeenCalledWith({ queryKey: keyOrgB, exact: true });
    expect(queryHarness.qc.getQueryData(keyOrgB)).toBeUndefined();

    // 3) Query auth error purges cache before firing onScopeRevoked.
    cancelSpy.mockClear();
    removeSpy.mockClear();
    const onScopeRevoked = vi.fn();
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    queryHarness.qc.setQueryData(keyOrgB, [makeTemplateView({ name: 'Org B Template' })]);
    queryHarness.state = {
      ...queryHarness.state,
      isError: true,
      error: Object.assign(new Error('auth'), { reason: 'auth' as const, epoch: 1 }),
    };
    driver.render(makeSettingsCardProps({ orgSlug: ORG_B, onScopeRevoked }));
    expect(cancelSpy).toHaveBeenCalledWith({ queryKey: keyOrgB, exact: true });
    expect(removeSpy).toHaveBeenCalledWith({ queryKey: keyOrgB, exact: true });
    expect(queryHarness.qc.getQueryData(keyOrgB)).toBeUndefined();
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);

    // 4) Unmount cancels and purges active org-templates cache.
    cancelSpy.mockClear();
    removeSpy.mockClear();
    queryHarness.state = { ...queryHarness.state, isError: false, error: null };
    queryHarness.qc.setQueryData(keyOrgB, [makeTemplateView({ name: 'Org B Template' })]);
    driver.unmount();
    expect(cancelSpy).toHaveBeenCalledWith({ queryKey: keyOrgB, exact: true });
    expect(removeSpy).toHaveBeenCalledWith({ queryKey: keyOrgB, exact: true });
    expect(queryHarness.qc.getQueryData(keyOrgB)).toBeUndefined();
  });

  it('locks org-templates Retry against double-taps, disables while isFetching, and surfaces distinct rate-limited and offline errors', async () => {
    const refetchDeferred = createDeferred<unknown>();
    const refetchSpy = vi.fn(() => refetchDeferred.promise);
    queryHarness.state = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: Object.assign(new Error('rate-limited'), {
        reason: 'rate-limited' as const,
        retryAfterSeconds: 45,
        epoch: 1,
      }),
      refetch: refetchSpy,
    };

    const driver = createSettingsCardDriver();
    activeDriver = driver;
    const props = makeSettingsCardProps();
    driver.render(props);

    // Open template picker to display org templates error + Retry button.
    const changeTemplateA11y = t('meetings.detail.settings.template.changeA11y', {
      name: t('meetings.record.template.general'),
    });
    (findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, changeTemplateA11y)!.props[
      'onPress'
    ] as () => void)();
    driver.flushDirty();

    // Rate-limited error displays wait seconds message instead of generic loadOrgError.
    expect(
      findBodyText(driver.tree(), t('meetings.detail.error.rateLimitedWait', { seconds: '45' })),
    ).toBe(true);

    // Rapid double-tap on Retry fires refetch ONLY once and marks button disabled + busy.
    const retryBtn = findButtonByLabel(
      driver.tree(),
      stubComponents.SecondaryButton,
      t('meetings.prep.retry'),
    );
    expect(retryBtn).toBeDefined();
    expect(retryBtn?.props['disabled']).toBe(false);
    (retryBtn!.props['onPress'] as () => void)();
    (retryBtn!.props['onPress'] as () => void)();
    expect(refetchSpy).toHaveBeenCalledTimes(1);

    driver.flushDirty();
    const retryBtnBusy = findButtonByLabel(
      driver.tree(),
      stubComponents.SecondaryButton,
      t('meetings.prep.retry'),
    );
    expect(retryBtnBusy?.props['disabled']).toBe(true);
    expect(retryBtnBusy?.props['busy']).toBe(true);

    // Settling the refetch releases the lock.
    refetchDeferred.resolve(undefined);
    await driver.settle();
    expect(
      findButtonByLabel(driver.tree(), stubComponents.SecondaryButton, t('meetings.prep.retry'))
        ?.props['disabled'],
    ).toBe(false);

    // When isFetching is true, Retry button is disabled and ignores taps.
    queryHarness.state = {
      ...queryHarness.state,
      isFetching: true,
      error: Object.assign(new Error('offline'), {
        reason: 'offline' as const,
        epoch: 1,
      }),
    };
    driver.render(props);
    expect(findBodyText(driver.tree(), t('meetings.detail.settings.offlineNote'))).toBe(true);
    const retryBtnFetching = findButtonByLabel(
      driver.tree(),
      stubComponents.SecondaryButton,
      t('meetings.prep.retry'),
    );
    expect(retryBtnFetching?.props['disabled']).toBe(true);
    expect(retryBtnFetching?.props['busy']).toBe(true);
    (retryBtnFetching!.props['onPress'] as () => void)();
    expect(refetchSpy).toHaveBeenCalledTimes(1);
  });

  it('sanitizes and bounds meetingTitle, tpl.name, and displayName in Alerts, accessibilityLabels, UI text, and feedback banners', async () => {
    const rawMeetingTitle = `Họp\u202e\nQ4\u0007\u{e0041}${'X'.repeat(230)}`;
    const expectedMeetingTitle = sanitizeSettingsDisplayText(
      rawMeetingTitle,
      MAX_SETTINGS_TITLE_LENGTH,
      t('meetings.upcoming.untitled'),
    );
    const rawTemplateName = `Mẫu\u202e\tBán hàng\u0000\ud83d${'Y'.repeat(140)}`;
    const expectedTemplateName = sanitizeSettingsDisplayText(
      rawTemplateName,
      MAX_SETTINGS_TEMPLATE_NAME_LENGTH,
      t('meetings.detail.settings.template.orgBadge'),
    );
    const rawReaderName = `Bình\u202e\nTrần\u200b\u0007${'Z'.repeat(140)}`;
    const expectedReaderName = sanitizeSettingsDisplayText(
      rawReaderName,
      MAX_SETTINGS_DISPLAY_NAME_LENGTH,
      t('meetings.detail.actionItem.unknownMember'),
    );
    const rawCandidateName = '\u200b\u202e\u2800\ud83d';
    const expectedCandidateName = t('meetings.detail.actionItem.unknownMember');

    queryHarness.state = {
      ...queryHarness.state,
      data: [makeTemplateView({ name: rawTemplateName })],
    };

    const driver = createSettingsCardDriver();
    activeDriver = driver;
    const props = makeSettingsCardProps({
      meetingTitle: rawMeetingTitle,
      summaryTemplate: 'custom',
      minutesTemplate: {
        name: rawTemplateName,
        hash: '0123456789abcdef0123456789abcdef',
        sections: [{ key: 's1', title: 'Tóm tắt', hint: 'Chính' }],
      },
      orgMembers: makeOrgMembers([
        { userId: USER_RECORDER, displayName: 'An Nguyen', email: 'an@example.test', role: 'owner' },
        { userId: USER_MEMBER_1, displayName: rawReaderName, email: 'binh@example.test', role: 'member' },
        { userId: USER_MEMBER_2, displayName: rawCandidateName, email: rawCandidateName, role: 'member' },
      ]),
    });
    driver.render(props);

    // 1) Active custom template Badge & Change button accessibilityLabel are sanitized and bounded.
    const activeBadge = findElementsByType(driver.tree(), stubComponents.Badge).find(
      (el) => el.props['label'] === expectedTemplateName,
    );
    expect(activeBadge).toBeDefined();
    const changeBtn = findButtonByA11y(
      driver.tree(),
      stubComponents.SecondaryButton,
      t('meetings.detail.settings.template.changeA11y', { name: expectedTemplateName }),
    );
    expect(changeBtn).toBeDefined();

    // Open template picker -> org template Pressable a11y + Text + custom template feedback banner sanitized.
    (changeBtn!.props['onPress'] as () => void)();
    driver.flushDirty();
    const tplBtn = findButtonByA11y(
      driver.tree(),
      stubComponents.Pressable,
      t('meetings.detail.settings.template.selectA11y', { name: expectedTemplateName }),
    );
    expect(tplBtn).toBeDefined();
    expect(
      findElementsByType(tplBtn, stubComponents.Text).some(
        (el) => el.props['children'] === expectedTemplateName,
      ),
    ).toBe(true);
    (tplBtn!.props['onPress'] as () => void)();
    await driver.settle();
    expect(
      findBodyText(
        driver.tree(),
        t('meetings.detail.settings.template.updatedSuccess', { name: expectedTemplateName }),
      ),
    ).toBe(true);

    // 2) Candidate with invisible-only name falls back to unknownMemberLabel in list, a11y, and addedSuccess banner.
    (findButtonByA11y(
      driver.tree(),
      stubComponents.SecondaryButton,
      t('meetings.detail.settings.readers.addA11y'),
    )!.props['onPress'] as () => void)();
    driver.flushDirty();
    const candidateBtn = findButtonByA11y(
      driver.tree(),
      stubComponents.Pressable,
      t('meetings.detail.settings.readers.addCandidateA11y', { name: expectedCandidateName }),
    );
    expect(candidateBtn).toBeDefined();
    (candidateBtn!.props['onPress'] as () => void)();
    await driver.settle();
    expect(
      findBodyText(
        driver.tree(),
        t('meetings.detail.settings.readers.addedSuccess', { name: expectedCandidateName }),
      ),
    ).toBe(true);

    // 3) Reader row text, remove button a11y, Alert body, and removedSuccess banner are sanitized.
    expect(
      findElementsByType(driver.tree(), stubComponents.Text).some(
        (el) => el.props['children'] === expectedReaderName,
      ),
    ).toBe(true);
    const removeBtn = findButtonByA11y(
      driver.tree(),
      stubComponents.SecondaryButton,
      t('meetings.detail.settings.readers.removeA11y', { name: expectedReaderName }),
    );
    expect(removeBtn).toBeDefined();
    (removeBtn!.props['onPress'] as () => void)();
    expect(alertHarness.calls[0]?.message).toBe(
      t('meetings.detail.settings.readers.removeConfirmBody', { name: expectedReaderName }),
    );
    alertHarness.calls[0]?.buttons[1]?.onPress?.();
    await driver.settle();
    expect(
      findBodyText(
        driver.tree(),
        t('meetings.detail.settings.readers.removedSuccess', { name: expectedReaderName }),
      ),
    ).toBe(true);

    // 4) Delete button a11y and Alert body are sanitized and bounded.
    const deleteBtn = findButtonByA11y(
      driver.tree(),
      stubComponents.DangerButton,
      t('meetings.detail.settings.delete.buttonA11y', { title: expectedMeetingTitle }),
    );
    expect(deleteBtn).toBeDefined();
    (deleteBtn!.props['onPress'] as () => void)();
    expect(alertHarness.calls[1]?.message).toBe(
      t('meetings.detail.settings.delete.confirmBody', { title: expectedMeetingTitle }),
    );
  });

  it('adds accessibilityLabel to saving ActivityIndicators and polite/alert live regions to feedback Banner containers', async () => {
    const builtInDeferred = createDeferred<{ meetingId: string; summaryTemplate: string }>();
    const customDeferred = createDeferred<{ meetingId: string; summaryTemplate: string }>();
    const deleteDeferred = createDeferred<{ meetingId: string; shredded: boolean }>();

    resetCardHarness(
      makeFakeSettingsClient({
        setTemplate: (input) =>
          input['summaryTemplate'] === 'custom' ? customDeferred.promise : builtInDeferred.promise,
        deleteMeeting: () => deleteDeferred.promise,
      }),
    );

    const driver = createSettingsCardDriver();
    activeDriver = driver;
    const props = makeSettingsCardProps();
    driver.render(props);

    const changeTemplateA11y = t('meetings.detail.settings.template.changeA11y', {
      name: t('meetings.record.template.general'),
    });
    (findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, changeTemplateA11y)!.props[
      'onPress'
    ] as () => void)();
    driver.flushDirty();

    // 1) Built-in template saving ActivityIndicator carries accessibilityLabel.
    (findButtonByA11y(
      driver.tree(),
      stubComponents.Pressable,
      t('meetings.detail.settings.template.selectA11y', {
        name: t('meetings.record.template.briefing'),
      }),
    )!.props['onPress'] as () => void)();
    driver.flushDirty();

    const savingBuiltInIndicators = findElementsByType(
      driver.tree(),
      stubComponents.ActivityIndicator,
    );
    expect(savingBuiltInIndicators.length).toBeGreaterThan(0);
    for (const indicator of savingBuiltInIndicators) {
      expect(indicator.props['accessibilityLabel']).toBe(
        t('meetings.detail.settings.template.saving'),
      );
    }

    // Resolve built-in with info banner -> polite live region, NO alert role.
    builtInDeferred.resolve({ meetingId: MEETING_1, summaryTemplate: 'briefing' });
    await driver.settle();
    const infoLiveViews = findElementsByType(driver.tree(), stubComponents.View).filter(
      (el) =>
        el.props['accessibilityLiveRegion'] === 'polite' &&
        findElementsByType(el, stubComponents.Banner).some((b) => b.props['tone'] === 'info'),
    );
    expect(infoLiveViews).toHaveLength(1);
    expect(infoLiveViews[0]?.props['accessibilityRole']).toBeUndefined();

    // 2) Custom org template saving ActivityIndicator carries accessibilityLabel.
    (findButtonByA11y(driver.tree(), stubComponents.SecondaryButton, changeTemplateA11y)!.props[
      'onPress'
    ] as () => void)();
    driver.flushDirty();
    (findButtonByA11y(
      driver.tree(),
      stubComponents.Pressable,
      t('meetings.detail.settings.template.selectA11y', { name: 'Biên bản họp bán hàng' }),
    )!.props['onPress'] as () => void)();
    driver.flushDirty();

    const savingCustomIndicators = findElementsByType(
      driver.tree(),
      stubComponents.ActivityIndicator,
    );
    expect(savingCustomIndicators.length).toBeGreaterThan(0);
    for (const indicator of savingCustomIndicators) {
      expect(indicator.props['accessibilityLabel']).toBe(
        t('meetings.detail.settings.template.saving'),
      );
    }

    // Reject custom template with error -> danger Banner container has polite live region + alert role.
    customDeferred.reject(new Error('network-fail'));
    await driver.settle();
    const dangerTemplateViews = findElementsByType(driver.tree(), stubComponents.View).filter(
      (el) =>
        el.props['accessibilityLiveRegion'] === 'polite' &&
        el.props['accessibilityRole'] === 'alert' &&
        findElementsByType(el, stubComponents.Banner).some((b) => b.props['tone'] === 'danger'),
    );
    expect(dangerTemplateViews.length).toBeGreaterThanOrEqual(1);

    // 3) Delete failure -> danger Banner container has polite live region + alert role.
    (findButtonByA11y(
      driver.tree(),
      stubComponents.DangerButton,
      t('meetings.detail.settings.delete.buttonA11y', { title: props.meetingTitle }),
    )!.props['onPress'] as () => void)();
    alertHarness.calls[0]?.buttons[1]?.onPress?.();
    driver.flushDirty();
    deleteDeferred.reject(new Error('delete-fail'));
    await driver.settle();

    const dangerDeleteViews = findElementsByType(driver.tree(), stubComponents.View).filter(
      (el) =>
        el.props['accessibilityLiveRegion'] === 'polite' &&
        el.props['accessibilityRole'] === 'alert' &&
        findElementsByType(el, stubComponents.Banner).some((b) => b.props['tone'] === 'danger'),
    );
    expect(dangerDeleteViews.length).toBeGreaterThanOrEqual(2);

    // 4) All Pressable buttons preserve >= 44 px touch target height.
    const pressables = findElementsByType(driver.tree(), stubComponents.Pressable);
    for (const p of pressables) {
      const style = p.props['style'] as Record<string, unknown> | undefined;
      if (style && typeof style['minHeight'] === 'number') {
        expect(style['minHeight']).toBeGreaterThanOrEqual(44);
      }
    }
  });
});
