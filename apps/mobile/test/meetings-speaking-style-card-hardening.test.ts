// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Mobile SpeakingStyleCard hardening (#10852):
// (1) Epoch-fenced onKernelError, strict non-empty userId/meetingId binding, stale/abort suppression,
//     and mounted + per-(org, user, meeting, epoch) deduplicated revocation/not-found callbacks,
// (2) Synchronous tap locks, race fencing, and try/catch for Copy/Share and Retry,
// (3) Active React Query cache purge on accessRevoked / isReadOnly / module-disabled / auth / not-found,
//     hidden stale metrics & buttons on read-only/revoked, and offline/reconnect seenSigRef tracking,
// (4) Speaker/filler sanitization (controls, bidi/\p{Cf}, Unicode Tags, lone surrogates, NFC, fallback)
//     and finite clamping for talkShare bar widths, WPM, fillerWords, and fillerTop[].count,
// (5) Accessibility live regions / alert roles on loading, error, and shareFeedback banners,
//     radiogroup role + label on sort controls, and source hygiene.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { SharePort } from '../src/platform/share.ts';
import type {
  loadMeetingSpeakingStyle,
  MeetingActionFailureReason,
} from '../src/screens/meetings/actions.ts';
import { safeMeetingErrorKey } from '../src/screens/meetings/model.ts';
import type { SpeakerStyle, SpeakingStyle } from '../src/screens/meetings/slice3y-model.ts';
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

interface RegisteredStyleQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
  staleTime: unknown;
  refetchOnWindowFocus: unknown;
}

type MockQueryError = Error & {
  reason?: MeetingActionFailureReason;
  epoch?: number;
  stale?: boolean;
};

interface MockStyleQueryState {
  data: SpeakingStyle | undefined;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  error: MockQueryError | null;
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

const queryClientHarness = vi.hoisted(() => ({
  removeQueries: vi.fn(),
  invalidateQueries: vi.fn(async () => undefined),
}));

const queryHarness = vi.hoisted(() => ({
  registered: null as RegisteredStyleQuery | null,
  state: {
    data: undefined as SpeakingStyle | undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  } as MockStyleQueryState,
}));

const actionsOverride = vi.hoisted(() => ({
  loadMeetingSpeakingStyle: null as
    | ((...args: Parameters<typeof loadMeetingSpeakingStyle>) => unknown)
    | null,
}));

const stubComponents = vi.hoisted(() => {
  const View = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const ActivityIndicator = (props: Record<string, unknown>) => props;
  const Badge = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const ChoiceChip = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const SectionHeading = (props: Record<string, unknown>) => props;
  return {
    View,
    Text,
    ActivityIndicator,
    Badge,
    Banner,
    Body,
    ChoiceChip,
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
    useQueryClient: () => queryClientHarness,
    useQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
      staleTime?: unknown;
      refetchOnWindowFocus?: unknown;
    }) => {
      queryHarness.registered = {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
        staleTime: options.staleTime,
        refetchOnWindowFocus: options.refetchOnWindowFocus,
      };
      return queryHarness.state;
    },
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
  ChoiceChip: stubComponents.ChoiceChip,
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

vi.mock('../src/screens/meetings/actions.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/screens/meetings/actions.ts')>();
  return {
    ...actual,
    loadMeetingSpeakingStyle: (...args: Parameters<typeof actual.loadMeetingSpeakingStyle>) =>
      actionsOverride.loadMeetingSpeakingStyle
        ? actionsOverride.loadMeetingSpeakingStyle(...args)
        : actual.loadMeetingSpeakingStyle(...args),
  };
});

const {
  SpeakingStyleCard,
  clampSpeakingNonNegInt,
  clampSpeakingUnitShare,
  sanitizeSpeakingDisplayText,
} = await import('../src/screens/meetings/SpeakingStyleCard.tsx');

type CardProps = Parameters<typeof SpeakingStyleCard>[0];
const trVi = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';

function makeSpeaker(overrides: Partial<SpeakerStyle> = {}): SpeakerStyle {
  return {
    speaker: 'Minh An',
    seconds: 120,
    words: 240,
    wordsPerMinute: 120,
    fillerWords: 3,
    fillerShare: 0.0125,
    fillerTop: [{ word: 'ờm', count: 2 }],
    longestStretchSeconds: 35,
    ...overrides,
  };
}

function makeStyleData(
  speakers: SpeakerStyle[] = [
    makeSpeaker({ speaker: 'Minh An', seconds: 150, wordsPerMinute: 120 }),
    makeSpeaker({ speaker: 'Lan Chi', seconds: 50, wordsPerMinute: 100 }),
  ],
  meetingId = MEETING_1,
): SpeakingStyle {
  return {
    meetingId,
    stage: 'published',
    speakers,
  };
}

function makeSharePort(overrides: Partial<SharePort> = {}): SharePort {
  return {
    copyText: vi.fn(async () => true),
    shareText: vi.fn(async () => 'shared' as const),
    ...overrides,
  };
}

function makeCardProps(overrides: Partial<CardProps> = {}): CardProps {
  return {
    meetingId: MEETING_1,
    meetingTitle: 'Họp giao ban tuần',
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'member',
    hasTranscript: true,
    transcriptSignature: 'sig-v1',
    locale: 'vi',
    isReadOnly: false,
    hasLiveDetail: true,
    accessRevoked: false,
    sharePort: makeSharePort(),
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
    if (Object.is(cur.type, component)) {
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
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.SecondaryButton).find(
    (el) => el.props['label'] === label,
  );
}

function findBodyTexts(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Body)
    .map((el) => el.props['children'])
    .filter((child): child is string => typeof child === 'string');
}

function findTextStrings(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Text)
    .map((el) => el.props['children'])
    .filter((child): child is string => typeof child === 'string');
}

function findBannerTextsByTone(node: ReactNode, tone: 'info' | 'warn' | 'danger'): string[] {
  const banners = findElementsByType(node, stubComponents.Banner).filter(
    (el) => el.props['tone'] === tone,
  );
  const texts: string[] = [];
  for (const banner of banners) {
    texts.push(...findBodyTexts(banner));
  }
  return texts;
}

function pressElement(el: ReactElement<Record<string, unknown>> | undefined): void {
  if (!el) throw new Error('Expected interactive element to be present');
  const onPress = el.props['onPress'];
  if (typeof onPress !== 'function') {
    throw new Error('Expected element to have an onPress function');
  }
  (onPress as () => void)();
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
    const tree = SpeakingStyleCard(props);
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
      throw new Error('SpeakingStyleCard exceeded render convergence limit');
    }
    return tree;
  }

  function flushDirty(): ReactNode {
    if (!latestProps) throw new Error('Cannot flush before initial render');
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
  runtimeHarness.clientFor.mockClear();

  queryClientHarness.removeQueries.mockReset();
  queryClientHarness.invalidateQueries.mockReset();
  queryClientHarness.invalidateQueries.mockResolvedValue(undefined);

  queryHarness.registered = null;
  queryHarness.state = {
    data: makeStyleData(),
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  };

  actionsOverride.loadMeetingSpeakingStyle = null;
}

describe('SpeakingStyleCard hardening (#10852)', () => {
  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    resetHarness();
  });

  it('1a. enforces strict non-empty userId and meetingId in enabled and fail-closed tenant/user binding', async () => {
    const loadSpy = vi.fn(async () => ({ ok: true as const, value: makeStyleData() }));
    actionsOverride.loadMeetingSpeakingStyle = loadSpy;

    // Missing / blank userId disables query and renders null
    for (const badUserId of [null, '', '   ']) {
      resetHarness();
      actionsOverride.loadMeetingSpeakingStyle = loadSpy;
      const driver = createCardDriver();
      const tree = driver.render(makeCardProps({ userId: badUserId }));
      expect(tree).toBeNull();
      expect(queryHarness.registered?.enabled).toBe(false);
    }

    // Blank meetingId disables query and renders null
    resetHarness();
    actionsOverride.loadMeetingSpeakingStyle = loadSpy;
    const blankMeetingDriver = createCardDriver();
    expect(blankMeetingDriver.render(makeCardProps({ meetingId: '   ' }))).toBeNull();
    expect(queryHarness.registered?.enabled).toBe(false);

    // boundUserId === null fails closed (must NOT invoke RPC)
    resetHarness();
    actionsOverride.loadMeetingSpeakingStyle = loadSpy;
    runtimeHarness.boundUserId = null;
    const nullBoundDriver = createCardDriver();
    nullBoundDriver.render(makeCardProps());
    expect(queryHarness.registered?.enabled).toBe(true);
    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    expect(loadSpy).not.toHaveBeenCalled();

    // boundUserId mismatch fails closed
    resetHarness();
    actionsOverride.loadMeetingSpeakingStyle = loadSpy;
    runtimeHarness.boundUserId = USER_2;
    const mismatchBoundDriver = createCardDriver();
    mismatchBoundDriver.render(makeCardProps({ userId: USER_1 }));
    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    expect(loadSpy).not.toHaveBeenCalled();
  });

  it('1b. fences onKernelError behind matching tenant/epoch, mounted state, and non-aborted signal', async () => {
    const unauthErr = Object.assign(new Error('UNAUTHENTICATED'), {
      code: 'UNAUTHENTICATED',
      status: 401,
    });

    // Matching online tenant epoch, mounted, not aborted -> reports error
    actionsOverride.loadMeetingSpeakingStyle = vi.fn(
      async (deps: { onKernelError?: (err: unknown) => void }) => {
        deps.onKernelError?.(unauthErr);
        return { ok: false as const, reason: 'auth' as const };
      },
    );
    const driverOk = createCardDriver();
    driverOk.render(makeCardProps());
    await expect(
      queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('auth');
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledWith(unauthErr);

    const makeKernelErrorCapture = () => {
      let fn: ((err: unknown) => void) | undefined;
      return {
        capture: (cb: ((err: unknown) => void) | undefined) => {
          fn = cb;
        },
        invoke: (err: unknown) => {
          expect(fn).toBeDefined();
          fn?.(err);
        },
      };
    };

    // Epoch changed mid-flight -> onKernelError suppressed
    resetHarness();
    const epochDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
    const epochCapture = makeKernelErrorCapture();
    actionsOverride.loadMeetingSpeakingStyle = vi.fn(
      (deps: { onKernelError?: (err: unknown) => void }) => {
        epochCapture.capture(deps.onKernelError);
        return epochDeferred.promise;
      },
    );
    const driverEpoch = createCardDriver();
    driverEpoch.render(makeCardProps());
    const pEpoch = queryHarness.registered!.queryFn({ signal: new AbortController().signal });
    runtimeHarness.epoch += 1;
    epochCapture.invoke(unauthErr);
    epochDeferred.resolve({ ok: false, reason: 'auth' });
    await expect(pEpoch).rejects.toThrow('stale-session');
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    // Cross-tenant org switch mid-flight -> onKernelError suppressed
    resetHarness();
    const orgDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
    const orgCapture = makeKernelErrorCapture();
    actionsOverride.loadMeetingSpeakingStyle = vi.fn(
      (deps: { onKernelError?: (err: unknown) => void }) => {
        orgCapture.capture(deps.onKernelError);
        return orgDeferred.promise;
      },
    );
    const driverOrg = createCardDriver();
    driverOrg.render(makeCardProps());
    const pOrg = queryHarness.registered!.queryFn({ signal: new AbortController().signal });
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    orgCapture.invoke(unauthErr);
    orgDeferred.resolve({ ok: false, reason: 'auth' });
    await expect(pOrg).rejects.toThrow('stale-session');
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    // Aborted signal mid-flight -> onKernelError suppressed
    resetHarness();
    const abortDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
    const abortCapture = makeKernelErrorCapture();
    actionsOverride.loadMeetingSpeakingStyle = vi.fn(
      (deps: { onKernelError?: (err: unknown) => void }) => {
        abortCapture.capture(deps.onKernelError);
        return abortDeferred.promise;
      },
    );
    const driverAbort = createCardDriver();
    driverAbort.render(makeCardProps());
    const controller = new AbortController();
    const pAbort = queryHarness.registered!.queryFn({ signal: controller.signal });
    controller.abort();
    abortCapture.invoke(unauthErr);
    abortDeferred.resolve({ ok: false, reason: 'auth' });
    await expect(pAbort).rejects.toThrow('stale-session');
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    // Unmounted mid-flight -> onKernelError suppressed
    resetHarness();
    const unmountDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
    const unmountCapture = makeKernelErrorCapture();
    actionsOverride.loadMeetingSpeakingStyle = vi.fn(
      (deps: { onKernelError?: (err: unknown) => void }) => {
        unmountCapture.capture(deps.onKernelError);
        return unmountDeferred.promise;
      },
    );
    const driverUnmount = createCardDriver();
    driverUnmount.render(makeCardProps());
    const pUnmount = queryHarness.registered!.queryFn({ signal: new AbortController().signal });
    driverUnmount.unmount();
    unmountCapture.invoke(unauthErr);
    unmountDeferred.resolve({ ok: false, reason: 'auth' });
    await expect(pUnmount).rejects.toThrow('stale-session');
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
  });

  it('1c. avoids flashing danger banners on stale/aborted errors and deduplicates mounted revocation/not-found callbacks per (org, user, meeting, epoch)', async () => {
    const staleErr: MockQueryError = Object.assign(new Error('stale-session'), { stale: true });
    queryHarness.state = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: staleErr,
      refetch: vi.fn(async () => undefined),
    };
    const staleDriver = createCardDriver();
    expect(staleDriver.render(makeCardProps())).toBeNull();

    // AbortError also suppresses danger banner
    const abortErr = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    queryHarness.state = {
      ...queryHarness.state,
      error: abortErr,
    };
    expect(staleDriver.render(makeCardProps())).toBeNull();

    // Error from an older epoch with a real reason still shows error + Retry (not blanked)
    const oldEpochErr: MockQueryError = Object.assign(new Error('refused'), {
      reason: 'refused' as const,
      epoch: 1,
    });
    runtimeHarness.epoch = 2;
    queryHarness.state = {
      ...queryHarness.state,
      error: oldEpochErr,
    };
    const oldEpochTree = staleDriver.render(makeCardProps());
    expect(findBannerTextsByTone(oldEpochTree, 'danger')).toContain(
      trVi(safeMeetingErrorKey('refused')),
    );

    // Same-tenant epoch bump via session.subscribe purges and invalidates for clean recovery
    queryClientHarness.removeQueries.mockClear();
    queryClientHarness.invalidateQueries.mockClear();
    runtimeHarness.epoch = 3;
    runtimeHarness.emitSessionChange();
    staleDriver.flushDirty();
    const expectedRecoveryKey = ['meetings', 'speaking-style', SERVER, ORG_A, USER_1, MEETING_1];
    expect(queryClientHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedRecoveryKey,
      exact: true,
    });
    expect(queryClientHarness.invalidateQueries).toHaveBeenCalledWith({
      queryKey: expectedRecoveryKey,
      exact: true,
    });

    // Deduplication per (org, user, meeting, epoch) across queryFn + error effect + repeat Error instance
    // plus local block disables useQuery (enabled=false) after qc.removeQueries to prevent refetch loops
    resetHarness();
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();
    actionsOverride.loadMeetingSpeakingStyle = vi.fn(async () => ({
      ok: false as const,
      reason: 'auth' as const,
    }));
    const driver = createCardDriver();
    driver.render(makeCardProps({ onScopeRevoked, onMeetingNotFound }));

    let caughtErr: MockQueryError | null = null;
    try {
      await queryHarness.registered!.queryFn({ signal: new AbortController().signal });
    } catch (err) {
      caughtErr = err as MockQueryError;
    }
    expect(caughtErr?.reason).toBe('auth');
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);

    // Local block disables query and returns null immediately so TanStack Query v5 cannot refetch-loop
    const blockedTree = driver.flushDirty();
    expect(blockedTree).toBeNull();
    expect(queryHarness.registered?.enabled).toBe(false);

    // Same error surfaced to useQuery.error effect -> still 1 call
    queryHarness.state = {
      ...queryHarness.state,
      isError: true,
      error: caughtErr,
    };
    driver.render(makeCardProps({ onScopeRevoked, onMeetingNotFound }));
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);

    // Brand-new Error instance on the SAME epoch -> still deduplicated to 1 call
    queryHarness.state = {
      ...queryHarness.state,
      isError: true,
      error: Object.assign(new Error('module-disabled'), {
        reason: 'module-disabled' as const,
        epoch: 1,
      }),
    };
    driver.render(makeCardProps({ onScopeRevoked, onMeetingNotFound }));
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);

    // Bumping epoch clears local block and fires once for the new epoch
    runtimeHarness.epoch = 2;
    queryHarness.state = {
      ...queryHarness.state,
      isError: true,
      error: Object.assign(new Error('auth'), { reason: 'auth' as const, epoch: 2 }),
    };
    driver.render(makeCardProps({ onScopeRevoked, onMeetingNotFound }));
    expect(onScopeRevoked).toHaveBeenCalledTimes(2);
    expect(queryHarness.registered?.enabled).toBe(false);

    // Not-found deduplication per (org, user, meeting, epoch)
    queryHarness.state = {
      ...queryHarness.state,
      isError: true,
      error: Object.assign(new Error('not-found'), { reason: 'not-found' as const, epoch: 2 }),
    };
    driver.render(makeCardProps({ onScopeRevoked, onMeetingNotFound }));
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);

    queryHarness.state = {
      ...queryHarness.state,
      isError: true,
      error: Object.assign(new Error('not-found'), { reason: 'not-found' as const, epoch: 2 }),
    };
    driver.render(makeCardProps({ onScopeRevoked, onMeetingNotFound }));
    expect(onMeetingNotFound).toHaveBeenCalledTimes(1);

    // Switching meetingId resets dedupe scope and fires once for MEETING_2
    queryHarness.state = {
      ...queryHarness.state,
      isError: true,
      error: Object.assign(new Error('not-found'), { reason: 'not-found' as const, epoch: 2 }),
    };
    driver.render(makeCardProps({ meetingId: MEETING_2, onScopeRevoked, onMeetingNotFound }));
    expect(onMeetingNotFound).toHaveBeenCalledTimes(2);

    // Unmounted fetch must NOT call onMeetingNotFound
    resetHarness();
    const unmountedNotFound = vi.fn();
    const nfDeferred = createDeferred<{ ok: false; reason: 'not-found' }>();
    actionsOverride.loadMeetingSpeakingStyle = vi.fn(() => nfDeferred.promise);
    const unmountDriver = createCardDriver();
    unmountDriver.render(makeCardProps({ onMeetingNotFound: unmountedNotFound }));
    const nfPromise = queryHarness.registered!.queryFn({ signal: new AbortController().signal });
    unmountDriver.unmount();
    nfDeferred.resolve({ ok: false, reason: 'not-found' });
    await expect(nfPromise).rejects.toThrow('stale-session');
    expect(unmountedNotFound).not.toHaveBeenCalled();
  });

  it('2a. locks Copy/Share synchronously, disables buttons while busy, catches rejections, and fences late completions across unmount/revocation/epoch changes', async () => {
    const copyDeferred = createDeferred<boolean>();
    const copyText = vi.fn(() => copyDeferred.promise);
    const shareText = vi.fn(async () => 'shared' as const);
    const sharePort = makeSharePort({ copyText, shareText });

    const driver = createCardDriver();
    const props = makeCardProps({ sharePort });
    let tree = driver.render(props);

    const copyBtn = findButtonByLabel(tree, trVi('meetings.detail.speakingStyle.copyButton'));
    const shareBtn = findButtonByLabel(tree, trVi('meetings.detail.speakingStyle.shareButton'));

    // Synchronous double-tap + cross-tap before re-render must invoke copyText only once
    pressElement(copyBtn);
    pressElement(copyBtn);
    pressElement(shareBtn);
    expect(copyText).toHaveBeenCalledTimes(1);
    expect(shareText).not.toHaveBeenCalled();

    tree = driver.flushDirty();
    expect(
      findButtonByLabel(tree, trVi('meetings.detail.speakingStyle.copyButton'))?.props['disabled'],
    ).toBe(true);
    expect(
      findButtonByLabel(tree, trVi('meetings.detail.speakingStyle.copyButton'))?.props['busy'],
    ).toBe(true);
    expect(
      findButtonByLabel(tree, trVi('meetings.detail.speakingStyle.shareButton'))?.props['disabled'],
    ).toBe(true);

    // Complete copy -> shows copied feedback and re-enables both buttons
    copyDeferred.resolve(true);
    tree = await driver.settle();
    expect(findBannerTextsByTone(tree, 'info')).toContain(
      trVi('meetings.detail.speakingStyle.copied'),
    );
    expect(
      findButtonByLabel(tree, trVi('meetings.detail.speakingStyle.copyButton'))?.props['disabled'],
    ).toBe(false);
    expect(
      findButtonByLabel(tree, trVi('meetings.detail.speakingStyle.shareButton'))?.props['disabled'],
    ).toBe(false);

    // Rejections in copyText and shareText fall back cleanly to shareUnavailable and release lock
    const throwingPort = makeSharePort({
      copyText: vi.fn(async () => {
        throw new Error('clipboard denied');
      }),
      shareText: vi.fn(async () => {
        throw new Error('share sheet crashed');
      }),
    });
    tree = driver.render(makeCardProps({ sharePort: throwingPort }));
    pressElement(findButtonByLabel(tree, trVi('meetings.detail.speakingStyle.copyButton')));
    tree = await driver.settle();
    expect(findBannerTextsByTone(tree, 'danger')).toContain(
      trVi('meetings.detail.speakingStyle.shareUnavailable'),
    );
    expect(
      findButtonByLabel(tree, trVi('meetings.detail.speakingStyle.shareButton'))?.props['disabled'],
    ).toBe(false);

    pressElement(findButtonByLabel(tree, trVi('meetings.detail.speakingStyle.shareButton')));
    tree = await driver.settle();
    expect(findBannerTextsByTone(tree, 'danger')).toContain(
      trVi('meetings.detail.speakingStyle.shareUnavailable'),
    );
    expect(
      findButtonByLabel(tree, trVi('meetings.detail.speakingStyle.copyButton'))?.props['disabled'],
    ).toBe(false);

    // Epoch bump mid-share suppresses late feedback
    const epochShareDeferred = createDeferred<'shared' | 'dismissed' | 'unavailable'>();
    tree = driver.render(
      makeCardProps({
        sharePort: makeSharePort({ shareText: vi.fn(() => epochShareDeferred.promise) }),
      }),
    );
    pressElement(findButtonByLabel(tree, trVi('meetings.detail.speakingStyle.shareButton')));
    tree = driver.flushDirty();
    runtimeHarness.epoch += 1;
    epochShareDeferred.resolve('shared');
    tree = await driver.settle();
    expect(findBannerTextsByTone(tree, 'info')).not.toContain(
      trVi('meetings.detail.speakingStyle.shared'),
    );
    expect(
      findButtonByLabel(tree, trVi('meetings.detail.speakingStyle.shareButton'))?.props['disabled'],
    ).toBe(false);

    // accessRevoked mid-copy suppresses late feedback
    const revokedCopyDeferred = createDeferred<boolean>();
    tree = driver.render(
      makeCardProps({
        sharePort: makeSharePort({ copyText: vi.fn(() => revokedCopyDeferred.promise) }),
      }),
    );
    pressElement(findButtonByLabel(tree, trVi('meetings.detail.speakingStyle.copyButton')));
    driver.flushDirty();
    expect(driver.render(makeCardProps({ accessRevoked: true }))).toBeNull();
    revokedCopyDeferred.resolve(true);
    await driver.settle();
    // Re-enabling shows no stale copied feedback from the revoked attempt
    tree = driver.render(makeCardProps({ accessRevoked: false }));
    expect(findBannerTextsByTone(tree, 'info')).not.toContain(
      trVi('meetings.detail.speakingStyle.copied'),
    );

    // Unmount mid-share prevents any post-unmount state updates
    const unmountShareDeferred = createDeferred<'shared' | 'dismissed' | 'unavailable'>();
    tree = driver.render(
      makeCardProps({
        sharePort: makeSharePort({ shareText: vi.fn(() => unmountShareDeferred.promise) }),
      }),
    );
    pressElement(findButtonByLabel(tree, trVi('meetings.detail.speakingStyle.shareButton')));
    driver.flushDirty();
    driver.unmount();
    unmountShareDeferred.resolve('shared');
    await Promise.resolve();
    await Promise.resolve();
    expect(hookDriver.dirty).toBe(false);
  });

  it('2b. guards Retry button synchronously against double-tap, disables while isFetching, and releases on rejection', async () => {
    const refetchDeferred = createDeferred<void>();
    const refetch = vi.fn(() => refetchDeferred.promise);
    const refusedErr: MockQueryError = Object.assign(new Error('refused'), {
      reason: 'refused' as const,
      epoch: 1,
    });
    queryHarness.state = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: refusedErr,
      refetch,
    };

    const driver = createCardDriver();
    let tree = driver.render(makeCardProps());
    expect(findBannerTextsByTone(tree, 'danger')).toContain(
      trVi(safeMeetingErrorKey('refused')),
    );

    const retryBtn = findButtonByLabel(tree, trVi('meetings.prep.retry'));
    expect(retryBtn?.props['disabled']).toBe(false);
    // Synchronous double-tap before re-render calls refetch only once
    pressElement(retryBtn);
    pressElement(retryBtn);
    expect(refetch).toHaveBeenCalledTimes(1);

    tree = driver.flushDirty();
    expect(findButtonByLabel(tree, trVi('meetings.prep.retry'))?.props['disabled']).toBe(true);
    expect(findButtonByLabel(tree, trVi('meetings.prep.retry'))?.props['busy']).toBe(true);

    // Rejecting refetch releases lock cleanly without crashing
    refetchDeferred.reject(new Error('refetch rejected'));
    tree = await driver.settle();
    expect(findButtonByLabel(tree, trVi('meetings.prep.retry'))?.props['disabled']).toBe(false);

    // While styleQuery.isFetching is true, Retry is disabled and programmatic tap is ignored
    const refetch2 = vi.fn(async () => undefined);
    queryHarness.state = {
      ...queryHarness.state,
      isFetching: true,
      refetch: refetch2,
    };
    tree = driver.render(makeCardProps());
    const busyRetryBtn = findButtonByLabel(tree, trVi('meetings.prep.retry'));
    expect(busyRetryBtn?.props['disabled']).toBe(true);
    expect(busyRetryBtn?.props['busy']).toBe(true);
    pressElement(busyRetryBtn);
    expect(refetch2).not.toHaveBeenCalled();
  });

  it('3. actively purges React Query cache on revocation/not-found/read-only, hides stale metrics when read-only/revoked, and tracks seenSigRef across offline/reconnect', async () => {
    const expectedKey = ['meetings', 'speaking-style', SERVER, ORG_A, USER_1, MEETING_1];
    const driver = createCardDriver();

    // Online mount with data -> renders metrics and Copy/Share buttons; 0 initial invalidations
    let tree = driver.render(makeCardProps({ transcriptSignature: 'sig-1' }));
    expect(findButtonByLabel(tree, trVi('meetings.detail.speakingStyle.copyButton'))).toBeDefined();
    expect(queryClientHarness.invalidateQueries).not.toHaveBeenCalled();
    expect(queryClientHarness.removeQueries).not.toHaveBeenCalled();

    // Going read-only actively purges cache and hides stale speaker metrics & Copy/Share buttons
    tree = driver.render(makeCardProps({ isReadOnly: true, transcriptSignature: 'sig-1' }));
    expect(tree).toBeNull();
    expect(queryClientHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });

    // Signature change while offline does NOT trigger invalidation yet
    tree = driver.render(makeCardProps({ isReadOnly: true, transcriptSignature: 'sig-2' }));
    expect(tree).toBeNull();
    expect(queryClientHarness.invalidateQueries).not.toHaveBeenCalled();

    // Reconnecting online triggers invalidation so reconnect does not miss changes
    tree = driver.render(makeCardProps({ isReadOnly: false, transcriptSignature: 'sig-2' }));
    expect(tree).not.toBeNull();
    expect(queryClientHarness.invalidateQueries).toHaveBeenCalledTimes(1);
    expect(queryClientHarness.invalidateQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });

    // Re-rendering online with unchanged signature does NOT cause redundant invalidations
    driver.render(makeCardProps({ isReadOnly: false, transcriptSignature: 'sig-2' }));
    expect(queryClientHarness.invalidateQueries).toHaveBeenCalledTimes(1);

    // Offline -> reconnect with SAME signature still invalidates once on reconnect
    driver.render(makeCardProps({ isReadOnly: true, transcriptSignature: 'sig-2' }));
    expect(queryClientHarness.invalidateQueries).toHaveBeenCalledTimes(1);
    driver.render(makeCardProps({ isReadOnly: false, transcriptSignature: 'sig-2' }));
    expect(queryClientHarness.invalidateQueries).toHaveBeenCalledTimes(2);

    // accessRevoked -> true actively purges cache and hides card even with cached data
    queryClientHarness.removeQueries.mockClear();
    tree = driver.render(makeCardProps({ accessRevoked: true, transcriptSignature: 'sig-2' }));
    expect(tree).toBeNull();
    expect(queryClientHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });

    // Fetch returning module-disabled, auth, or not-found purges exact queryKey
    for (const reason of ['module-disabled', 'auth', 'not-found'] as const) {
      resetHarness();
      actionsOverride.loadMeetingSpeakingStyle = vi.fn(async () => ({
        ok: false as const,
        reason,
      }));
      const fetchDriver = createCardDriver();
      fetchDriver.render(makeCardProps());
      await expect(
        queryHarness.registered!.queryFn({ signal: new AbortController().signal }),
      ).rejects.toThrow(reason);
      expect(queryClientHarness.removeQueries).toHaveBeenCalledWith({
        queryKey: expectedKey,
        exact: true,
      });
    }

    // session.subscribe tenant switch purges cache immediately
    resetHarness();
    const subDriver = createCardDriver();
    subDriver.render(makeCardProps());
    queryClientHarness.removeQueries.mockClear();
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    runtimeHarness.emitSessionChange();
    expect(queryClientHarness.removeQueries).toHaveBeenCalledWith({
      queryKey: expectedKey,
      exact: true,
    });
  });

  it('4. sanitizes speaker names and filler words (controls, bidi, Unicode Tags, lone surrogates, NFC) and clamps talkShare/WPM/fillers to finite values', () => {
    // Pure helper edge checks
    expect(
      sanitizeSpeakingDisplayText(
        '  Nguy\u0065\u0302\u0303n\u202E \u0007An\u009F\u{E0041}\uD800 🚀  ',
      ),
    ).toBe('Nguyễn An 🚀');
    expect(
      sanitizeSpeakingDisplayText(
        '\u0000\u001F\u007F\u009F\u200B\u202E\u2066\uFEFF\u{E0001}\u{E007F}\uDC01\uD800   ',
      ),
    ).toBe('');
    expect(clampSpeakingUnitShare(Number.NaN)).toBe(0);
    expect(clampSpeakingUnitShare(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampSpeakingUnitShare(-0.5)).toBe(0);
    expect(clampSpeakingUnitShare(0)).toBe(0);
    expect(clampSpeakingUnitShare(1.5)).toBe(1);
    expect(clampSpeakingNonNegInt(Number.NaN)).toBeNull();
    expect(clampSpeakingNonNegInt(Number.POSITIVE_INFINITY)).toBeNull();
    expect(clampSpeakingNonNegInt(-10)).toBeNull();
    expect(Object.is(clampSpeakingNonNegInt(-0), 0)).toBe(true);
    expect(clampSpeakingNonNegInt(124.9)).toBe(124);

    // Component render with dirty/corrupt speaker metrics
    const dirtyData = makeStyleData([
      makeSpeaker({
        speaker: 'Nguy\u0065\u0302\u0303n\u202E\u0007 An\u{E0041}\uD800',
        seconds: 100,
        wordsPerMinute: 124.8,
        fillerWords: 4.9,
        fillerShare: 1.8,
        fillerTop: [
          { word: 'ờm\u202E\u200B\u{E0041}\uD800', count: 3.7 },
          { word: '\u200B\u202E\uFEFF', count: 5 },
          { word: 'à', count: Number.NaN },
          { word: 'ừm', count: -2 },
        ],
      }),
      makeSpeaker({
        speaker: '\u200B\u202E\uFEFF\u{E0001}\u0000\uD800   ',
        seconds: 0,
        wordsPerMinute: Number.NaN,
        fillerWords: -7,
        fillerShare: Number.NaN,
        fillerTop: [
          { word: '\u200B\uFEFF', count: 2 },
          { word: 'thì', count: Number.POSITIVE_INFINITY },
        ],
      }),
      makeSpeaker({
        speaker: 'Lan Chi',
        seconds: Number.NaN,
        wordsPerMinute: -15,
        fillerWords: Number.POSITIVE_INFINITY,
        fillerShare: -0.2,
        fillerTop: [],
      }),
    ]);

    queryHarness.state = {
      ...queryHarness.state,
      data: dirtyData,
    };

    const driver = createCardDriver();
    const copiedTexts: string[] = [];
    const copyCapturePort = makeSharePort({
      copyText: vi.fn(async (text: string) => {
        copiedTexts.push(text);
        return true;
      }),
    });
    const tree = driver.render(
      makeCardProps({
        meetingTitle: 'Họp\u202E tuần\u{E0041}\uD800',
        sharePort: copyCapturePort,
      }),
    );
    const texts = findTextStrings(tree);

    // Sanitized NFC speaker name and localized fallback for invisible-only speaker
    expect(texts).toContain('Nguyễn An');
    expect(texts).toContain(trVi('meetings.detail.speakingStyle.speakerFallback'));
    for (const text of texts) {
      expect(text).not.toContain('\u202E');
      expect(text).not.toContain('\u0007');
      expect(text).not.toContain('\u{E0041}');
      expect(text).not.toContain('\uD800');
      expect(text).not.toContain('NaN');
      expect(text).not.toContain('Infinity');
      expect(text).not.toContain('-7');
      expect(text).not.toContain('-15');
    }

    // Clamped WPM, fillerWords, and sanitized fillerTop
    expect(texts).toContain(
      `${trVi('meetings.detail.speakingStyle.paceLabel')}: ${trVi('meetings.detail.speakingStyle.paceValue', { wpm: '124' })}`,
    );
    expect(texts).toContain(
      `${trVi('meetings.detail.speakingStyle.paceLabel')}: ${trVi('meetings.detail.speakingStyle.paceNone')}`,
    );
    expect(texts).toContain(
      `${trVi('meetings.detail.speakingStyle.topFillersLabel')}: ờm x3`,
    );
    expect(texts).toContain(
      `${trVi('meetings.detail.speakingStyle.topFillersLabel')}: ${trVi('meetings.detail.speakingStyle.topFillersNone')}`,
    );

    // Progress bars: 100% for active speaker, 0% (NOT misleading 2%) for 0-second / NaN speakers
    const progressBars = findElementsByType(tree, stubComponents.View).filter(
      (el) => el.props['accessibilityRole'] === 'progressbar',
    );
    expect(progressBars).toHaveLength(3);
    expect(progressBars[0]?.props['accessibilityValue']).toEqual({ min: 0, max: 100, now: 100 });
    const bar0Fill = findElementsByType(progressBars[0], stubComponents.View)[1];
    expect((bar0Fill?.props['style'] as Record<string, unknown> | undefined)?.['width']).toBe(
      '100%',
    );

    expect(progressBars[1]?.props['accessibilityValue']).toEqual({ min: 0, max: 100, now: 0 });
    const bar1Fill = findElementsByType(progressBars[1], stubComponents.View)[1];
    expect((bar1Fill?.props['style'] as Record<string, unknown> | undefined)?.['width']).toBe('0%');

    expect(progressBars[2]?.props['accessibilityValue']).toEqual({ min: 0, max: 100, now: 0 });
    const bar2Fill = findElementsByType(progressBars[2], stubComponents.View)[1];
    expect((bar2Fill?.props['style'] as Record<string, unknown> | undefined)?.['width']).toBe('0%');

    // Copy action also exports sanitized, finite-clamped plain text (zero bidi/tags/surrogates/NaN)
    pressElement(findButtonByLabel(tree, trVi('meetings.detail.speakingStyle.copyButton')));
    expect(copiedTexts).toHaveLength(1);
    expect(copiedTexts[0]).toContain('Nguyễn An');
    expect(copiedTexts[0]).not.toContain('\u202E');
    expect(copiedTexts[0]).not.toContain('\u{E0041}');
    expect(copiedTexts[0]).not.toContain('\uD800');
    expect(copiedTexts[0]).not.toContain('NaN');
    expect(copiedTexts[0]).not.toContain('Infinity');
  });

  it('5. exposes live regions, alert semantics, radiogroup role + label on sort chips, and preserves source hygiene', async () => {
    // Loading state has accessibilityLiveRegion="polite"
    queryHarness.state = {
      data: undefined,
      isPending: true,
      isFetching: true,
      isError: false,
      error: null,
      refetch: vi.fn(async () => undefined),
    };
    const driver = createCardDriver();
    let tree = driver.render(makeCardProps());
    const loadingRegion = findElementsByType(tree, stubComponents.View).find(
      (el) =>
        el.props['accessibilityLiveRegion'] === 'polite' &&
        findBodyTexts(el).includes(trVi('meetings.detail.speakingStyle.loading')),
    );
    expect(loadingRegion).toBeDefined();

    // Error banner has alert role + assertive live region
    queryHarness.state = {
      data: undefined,
      isPending: false,
      isFetching: false,
      isError: true,
      error: Object.assign(new Error('refused'), { reason: 'refused' as const, epoch: 1 }),
      refetch: vi.fn(async () => undefined),
    };
    tree = driver.render(makeCardProps());
    const errorRegion = findElementsByType(tree, stubComponents.View).find(
      (el) =>
        el.props['accessibilityRole'] === 'alert' &&
        el.props['accessibilityLiveRegion'] === 'assertive' &&
        findBannerTextsByTone(el, 'danger').includes(trVi(safeMeetingErrorKey('refused'))),
    );
    expect(errorRegion).toBeDefined();

    // Loaded multi-speaker card has radiogroup role + label on sort container
    const sharePort = makeSharePort({
      copyText: vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false),
    });
    queryHarness.state = {
      data: makeStyleData(),
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vi.fn(async () => undefined),
    };
    tree = driver.render(makeCardProps({ sharePort }));
    const radioGroup = findElementsByType(tree, stubComponents.View).find(
      (el) => el.props['accessibilityRole'] === 'radiogroup',
    );
    expect(radioGroup).toBeDefined();
    expect(radioGroup?.props['accessibilityLabel']).toBe(
      trVi('meetings.detail.speakingStyle.sortLabel'),
    );
    expect(findElementsByType(radioGroup, stubComponents.ChoiceChip)).toHaveLength(4);

    // Info shareFeedback banner announces politely
    pressElement(findButtonByLabel(tree, trVi('meetings.detail.speakingStyle.copyButton')));
    tree = await driver.settle();
    const infoFeedbackRegion = findElementsByType(tree, stubComponents.View).find(
      (el) =>
        el.props['accessibilityLiveRegion'] === 'polite' &&
        findBannerTextsByTone(el, 'info').includes(trVi('meetings.detail.speakingStyle.copied')),
    );
    expect(infoFeedbackRegion).toBeDefined();

    // Danger shareFeedback banner announces with alert role + assertive live region
    pressElement(findButtonByLabel(tree, trVi('meetings.detail.speakingStyle.copyButton')));
    tree = await driver.settle();
    const dangerFeedbackRegion = findElementsByType(tree, stubComponents.View).find(
      (el) =>
        el.props['accessibilityRole'] === 'alert' &&
        el.props['accessibilityLiveRegion'] === 'assertive' &&
        findBannerTextsByTone(el, 'danger').includes(
          trVi('meetings.detail.speakingStyle.shareUnavailable'),
        ),
    );
    expect(dangerFeedbackRegion).toBeDefined();

    // Sensitive query config and source hygiene
    expect(queryHarness.registered?.staleTime).toBe(Number.POSITIVE_INFINITY);
    expect(queryHarness.registered?.refetchOnWindowFocus).toBe(false);

    const cardSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/SpeakingStyleCard.tsx'),
      'utf8',
    );
    expect(cardSrc).not.toContain('\u2014');
    expect(cardSrc).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
    expect(cardSrc).not.toContain(['@ludy', 'kernel-contract'].join('/'));
  });
});
