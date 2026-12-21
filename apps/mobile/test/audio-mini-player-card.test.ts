// SPDX-License-Identifier: AGPL-3.0-only
// Unit and behavioral regression tests for Mobile AudioMiniPlayerCard (#10587):
// 1. Finite non-negative sanitization of durationSeconds, currentSeconds, rate, progressRatio, and ARIA values.
// 2. Trimmed, case-insensitive meetingId snapshot scoping with strict cross-meeting isolation.
// 3. Track onLayout/onPress guards (finite width/locationX, duration/disabled guards) and trackWidthRef reset on offline/unmount.
// 4. Positive-integer retryAfterSeconds normalization, fail-closed unknown errorReason, and loading retry guard.
// 5. Re-checking controlsDisabled inside all action handlers and reflecting isBuffering in accessibilityState.busy.
// 6. Alert/live-region semantics on offline and error banners, hidden duplicate clock text, and >= 48px touch targets.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import type {
  MeetingAudioErrorReason,
  MeetingAudioSnapshot,
  MeetingPlaybackRate,
} from '../src/platform/audio-player.ts';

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
  effects: [] as Array<EffectRecord | undefined>,
  effectCursor: 0,
  pendingEffects: [] as PendingEffect[],
}));

const stubComponents = vi.hoisted(() => {
  const ActivityIndicator = (_props: Record<string, unknown>): ReactNode => null;
  const Pressable = (_props: Record<string, unknown>): ReactNode => null;
  const Text = (_props: Record<string, unknown>): ReactNode => null;
  const View = (_props: Record<string, unknown>): ReactNode => null;
  const Banner = (_props: Record<string, unknown>): ReactNode => null;
  const Body = (_props: Record<string, unknown>): ReactNode => null;
  const SecondaryButton = (_props: Record<string, unknown>): ReactNode => null;
  return {
    ActivityIndicator,
    Pressable,
    Text,
    View,
    Banner,
    Body,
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
  Pressable: stubComponents.Pressable,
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
  AudioMiniPlayerCard,
  canTriggerAudioRetry,
  classifyAudioMiniPlayerError,
  computeAudioMiniPlayerMetrics,
  normalizeAudioMeetingId,
  normalizeRetryAfterSeconds,
  resolveTrackTapSeekSeconds,
  sanitizeAudioNonNegativeSeconds,
  sanitizePlaybackRate,
  sanitizeTrackWidth,
  scopeMiniPlayerSnapshot,
} = await import('../src/screens/meetings/AudioMiniPlayerCard.tsx');

type CardProps = Parameters<typeof AudioMiniPlayerCard>[0];

const t = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');

const MEETING_A_LOWER = '550e8400-e29b-41d4-a716-446655440000';
const MEETING_A_UPPER = '550E8400-E29B-41D4-A716-446655440000';
const MEETING_B = '550e8400-e29b-41d4-a716-446655440999';

function makeSnapshot(overrides: Partial<MeetingAudioSnapshot> = {}): MeetingAudioSnapshot {
  return {
    status: 'playing',
    meetingId: MEETING_A_LOWER,
    currentSeconds: 30,
    durationSeconds: 120,
    rate: 1,
    isBuffering: false,
    didJustFinish: false,
    errorReason: null,
    retryAfterSeconds: null,
    ...overrides,
  };
}

function makeProps(overrides: Partial<CardProps> = {}): CardProps {
  return {
    snapshot: makeSnapshot(),
    meetingId: MEETING_A_LOWER,
    durationHintSeconds: null,
    hasTranscript: true,
    autoFollow: false,
    isOffline: false,
    onTogglePlayPause: vi.fn(),
    onSkipBackward: vi.fn(),
    onSkipForward: vi.fn(),
    onSeekTo: vi.fn(),
    onCycleRate: vi.fn(),
    onToggleAutoFollow: vi.fn(),
    onRetry: vi.fn(),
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

function findPressables(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.Pressable);
}

function findViews(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.View);
}

function findTexts(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.Text);
}

function findBanners(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.Banner);
}

function findBodyTexts(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Body)
    .map((el) => el.props['children'])
    .filter((child): child is string => typeof child === 'string');
}

function findSecondaryButtons(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.SecondaryButton);
}

function findActivityIndicators(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.ActivityIndicator);
}

function findSeekTrack(tree: ReactNode): ReactElement<Record<string, unknown>> {
  const track = findPressables(tree).find((el) => el.props['accessibilityRole'] === 'adjustable');
  if (!track) {
    throw new Error('Expected adjustable seek track Pressable to be present');
  }
  return track;
}

function findActionButtons(tree: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findPressables(tree).filter((el) => el.props['accessibilityRole'] === 'button');
}

function invokePress(
  el: ReactElement<Record<string, unknown>> | undefined,
  event?: Record<string, unknown>,
): void {
  if (!el) throw new Error('Expected interactive element to be present');
  const onPress = el.props['onPress'];
  if (typeof onPress !== 'function') {
    throw new Error('Expected element to have an onPress function');
  }
  (onPress as (e?: Record<string, unknown>) => void)(event);
}

function invokeLayout(el: ReactElement<Record<string, unknown>>, width: number): void {
  const onLayout = el.props['onLayout'];
  if (typeof onLayout !== 'function') {
    throw new Error('Expected element to have an onLayout function');
  }
  (onLayout as (e: { nativeEvent: { layout: { width: number } } }) => void)({
    nativeEvent: { layout: { width } },
  });
}

function createCardDriver() {
  function flushEffects(): void {
    const pending = hookDriver.pendingEffects.splice(0);
    for (const item of pending) {
      const prev = hookDriver.effects[item.idx];
      if (prev && typeof prev.cleanup === 'function') {
        prev.cleanup();
      }
      const cleanup = item.effect();
      hookDriver.effects[item.idx] = { deps: item.deps, cleanup };
    }
  }

  function renderWithoutEffects(props: CardProps): ReactNode {
    hookDriver.refCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    const rawTree = AudioMiniPlayerCard(props);
    return materializeTree(rawTree);
  }

  function render(props: CardProps): ReactNode {
    const tree = renderWithoutEffects(props);
    flushEffects();
    return tree;
  }

  function unmount(): void {
    for (let i = 0; i < hookDriver.effects.length; i += 1) {
      const rec = hookDriver.effects[i];
      if (rec && typeof rec.cleanup === 'function') {
        rec.cleanup();
      }
    }
    hookDriver.refs = [];
    hookDriver.effects = [];
    hookDriver.pendingEffects = [];
  }

  return { render, renderWithoutEffects, flushEffects, unmount };
}

beforeEach(() => {
  hookDriver.refs = [];
  hookDriver.refCursor = 0;
  hookDriver.effects = [];
  hookDriver.effectCursor = 0;
  hookDriver.pendingEffects = [];
});

afterEach(() => {
  for (let i = 0; i < hookDriver.effects.length; i += 1) {
    const rec = hookDriver.effects[i];
    if (rec && typeof rec.cleanup === 'function') {
      rec.cleanup();
    }
  }
  hookDriver.refs = [];
  hookDriver.effects = [];
  hookDriver.pendingEffects = [];
});

describe('AudioMiniPlayerCard pure helpers (#10587)', () => {
  it('sanitizes non-finite and negative seconds, playback rates, progress ratios, and ARIA ranges', () => {
    expect(sanitizeAudioNonNegativeSeconds(42.5)).toBe(42.5);
    expect(sanitizeAudioNonNegativeSeconds(0)).toBe(0);
    expect(sanitizeAudioNonNegativeSeconds(-0)).toBe(0);
    expect(sanitizeAudioNonNegativeSeconds(-12)).toBe(0);
    expect(sanitizeAudioNonNegativeSeconds(Number.NaN)).toBe(0);
    expect(sanitizeAudioNonNegativeSeconds(Number.POSITIVE_INFINITY)).toBe(0);
    expect(sanitizeAudioNonNegativeSeconds(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(sanitizeAudioNonNegativeSeconds(null)).toBe(0);
    expect(sanitizeAudioNonNegativeSeconds(undefined)).toBe(0);

    expect(sanitizePlaybackRate(1)).toBe(1);
    expect(sanitizePlaybackRate(1.25)).toBe(1.25);
    expect(sanitizePlaybackRate(1.5)).toBe(1.5);
    expect(sanitizePlaybackRate(2)).toBe(2);
    expect(sanitizePlaybackRate(Number.NaN)).toBe(1);
    expect(sanitizePlaybackRate(Number.POSITIVE_INFINITY)).toBe(1);
    expect(sanitizePlaybackRate(Number.NEGATIVE_INFINITY)).toBe(1);
    expect(sanitizePlaybackRate(0)).toBe(1);
    expect(sanitizePlaybackRate(-1.5)).toBe(1);
    expect(sanitizePlaybackRate(3)).toBe(1);

    const corrupt = computeAudioMiniPlayerMetrics(
      {
        currentSeconds: Number.NaN,
        durationSeconds: Number.POSITIVE_INFINITY,
        rate: Number.NaN as unknown as MeetingPlaybackRate,
      },
      Number.NEGATIVE_INFINITY,
    );
    expect(corrupt.effectiveDuration).toBe(0);
    expect(corrupt.clampedCurrent).toBe(0);
    expect(corrupt.currentLabel).toBe('00:00');
    expect(corrupt.durationLabel).toBe('--:--');
    expect(corrupt.progressRatio).toBe(0);
    expect(corrupt.progressPercent).toBe('0%');
    expect(corrupt.rate).toBe(1);
    expect(corrupt.rateLabel).toBe('1x');
    expect(corrupt.accessibilityValueMin).toBe(0);
    expect(corrupt.accessibilityValueMax).toBe(0);
    expect(corrupt.accessibilityValueNow).toBe(0);

    // Non-finite snapshot duration falls back to finite durationHintSeconds; overflow current clamps to duration.
    const hintFallback = computeAudioMiniPlayerMetrics(
      {
        currentSeconds: 180,
        durationSeconds: Number.POSITIVE_INFINITY,
        rate: 1.5,
      },
      90,
    );
    expect(hintFallback.effectiveDuration).toBe(90);
    expect(hintFallback.clampedCurrent).toBe(90);
    expect(hintFallback.progressRatio).toBe(1);
    expect(hintFallback.progressPercent).toBe('100%');
    expect(hintFallback.rateLabel).toBe('1.5x');
    expect(hintFallback.accessibilityValueMax).toBe(90);
    expect(hintFallback.accessibilityValueNow).toBe(90);

    // Positive currentSeconds with zero effectiveDuration keeps ARIA now <= max (0 <= 0).
    const zeroDuration = computeAudioMiniPlayerMetrics(
      {
        currentSeconds: 45,
        durationSeconds: 0,
        rate: 2,
      },
      null,
    );
    expect(zeroDuration.currentLabel).toBe('00:45');
    expect(zeroDuration.durationLabel).toBe('--:--');
    expect(zeroDuration.progressPercent).toBe('0%');
    expect(zeroDuration.accessibilityValueMin).toBe(0);
    expect(zeroDuration.accessibilityValueMax).toBe(0);
    expect(zeroDuration.accessibilityValueNow).toBe(0);
  });

  it('normalizes meetingId whitespace and UUID casing while preserving cross-meeting isolation', () => {
    expect(normalizeAudioMeetingId(undefined)).toBeNull();
    expect(normalizeAudioMeetingId(null)).toBeNull();
    expect(normalizeAudioMeetingId('')).toBeNull();
    expect(normalizeAudioMeetingId('   \t\n  ')).toBeNull();
    expect(normalizeAudioMeetingId(`  ${MEETING_A_UPPER}  `)).toBe(MEETING_A_UPPER);

    const playingA = makeSnapshot({
      meetingId: MEETING_A_LOWER,
      currentSeconds: 48,
      durationSeconds: 120,
      status: 'playing',
      rate: 1.5,
    });

    // Omitted or whitespace-only meetingId keeps snapshot untouched.
    expect(scopeMiniPlayerSnapshot(playingA, undefined)).toBe(playingA);
    expect(scopeMiniPlayerSnapshot(playingA, '')).toBe(playingA);
    expect(scopeMiniPlayerSnapshot(playingA, '   \n\t  ')).toBe(playingA);

    // Whitespace and UUID case differences preserve active playback.
    expect(scopeMiniPlayerSnapshot(playingA, `  ${MEETING_A_UPPER}  `)).toBe(playingA);
    const paddedSnapshot = makeSnapshot({ meetingId: `  ${MEETING_A_UPPER}  `, currentSeconds: 61 });
    expect(scopeMiniPlayerSnapshot(paddedSnapshot, MEETING_A_LOWER)).toBe(paddedSnapshot);

    // Different meeting strictly isolates to an idle snapshot carrying trimmed meetingId and preserved rate.
    const isolated = scopeMiniPlayerSnapshot(playingA, `  ${MEETING_B}  `);
    expect(isolated).toEqual({
      status: 'idle',
      meetingId: MEETING_B,
      currentSeconds: 0,
      durationSeconds: 0,
      rate: 1.5,
      isBuffering: false,
      didJustFinish: false,
      errorReason: null,
      retryAfterSeconds: null,
    });

    // Null or blank snapshot.meetingId never leaks into another meeting.
    const unscoped = makeSnapshot({ meetingId: '   ', currentSeconds: 77, status: 'playing' });
    const scopedToA = scopeMiniPlayerSnapshot(unscoped, MEETING_A_LOWER);
    expect(scopedToA.status).toBe('idle');
    expect(scopedToA.meetingId).toBe(MEETING_A_LOWER);
    expect(scopedToA.currentSeconds).toBe(0);
  });

  it('validates track width and guards track tap seek targets', () => {
    expect(sanitizeTrackWidth(240)).toBe(240);
    expect(sanitizeTrackWidth(0)).toBe(0);
    expect(sanitizeTrackWidth(-10)).toBe(0);
    expect(sanitizeTrackWidth(Number.NaN)).toBe(0);
    expect(sanitizeTrackWidth(Number.POSITIVE_INFINITY)).toBe(0);
    expect(sanitizeTrackWidth(undefined)).toBe(0);

    expect(
      resolveTrackTapSeekSeconds({
        locationX: 100,
        trackWidth: 200,
        effectiveDuration: 120,
        controlsDisabled: false,
      }),
    ).toBe(60);

    expect(
      resolveTrackTapSeekSeconds({
        locationX: 100,
        trackWidth: 200,
        effectiveDuration: 120,
        controlsDisabled: true,
      }),
    ).toBeNull();
    expect(
      resolveTrackTapSeekSeconds({
        locationX: 100,
        trackWidth: 200,
        effectiveDuration: 0,
        controlsDisabled: false,
      }),
    ).toBeNull();
    expect(
      resolveTrackTapSeekSeconds({
        locationX: Number.NaN,
        trackWidth: 200,
        effectiveDuration: 120,
        controlsDisabled: false,
      }),
    ).toBeNull();
    expect(
      resolveTrackTapSeekSeconds({
        locationX: Number.POSITIVE_INFINITY,
        trackWidth: 200,
        effectiveDuration: 120,
        controlsDisabled: false,
      }),
    ).toBeNull();
    expect(
      resolveTrackTapSeekSeconds({
        locationX: 100,
        trackWidth: 0,
        effectiveDuration: 120,
        controlsDisabled: false,
      }),
    ).toBeNull();
    expect(
      resolveTrackTapSeekSeconds({
        locationX: 100,
        trackWidth: Number.NaN,
        effectiveDuration: 120,
        controlsDisabled: false,
      }),
    ).toBeNull();
  });

  it('normalizes retryAfterSeconds, classifies known errors, and fails closed on unknown errorReason', () => {
    expect(normalizeRetryAfterSeconds(0.1)).toBe(1);
    expect(normalizeRetryAfterSeconds(2.3)).toBe(3);
    expect(normalizeRetryAfterSeconds(15)).toBe(15);
    expect(normalizeRetryAfterSeconds(0)).toBeNull();
    expect(normalizeRetryAfterSeconds(-4)).toBeNull();
    expect(normalizeRetryAfterSeconds(Number.NaN)).toBeNull();
    expect(normalizeRetryAfterSeconds(Number.POSITIVE_INFINITY)).toBeNull();
    expect(normalizeRetryAfterSeconds(null)).toBeNull();
    expect(normalizeRetryAfterSeconds(undefined)).toBeNull();

    expect(classifyAudioMiniPlayerError('playing', 'auth', 5)).toEqual({
      hasError: false,
      isPermanentError: false,
      isRetryableError: false,
      isUnknownError: false,
      retryAfterSeconds: null,
      messageKey: null,
    });

    const permanentReasons: readonly MeetingAudioErrorReason[] = [
      'audio-expired',
      'meeting-not-found',
      'module-disabled',
      'unavailable',
      'auth',
    ];
    for (const reason of permanentReasons) {
      const state = classifyAudioMiniPlayerError('error', reason, 10);
      expect(state.hasError).toBe(true);
      expect(state.isPermanentError).toBe(true);
      expect(state.isRetryableError).toBe(false);
      expect(state.isUnknownError).toBe(false);
      expect(state.retryAfterSeconds).toBeNull();
    }

    const rateLimitedWait = classifyAudioMiniPlayerError('error', 'rate-limited', 4.2);
    expect(rateLimitedWait).toEqual({
      hasError: true,
      isPermanentError: false,
      isRetryableError: true,
      isUnknownError: false,
      retryAfterSeconds: 5,
      messageKey: 'meetings.detail.error.rateLimitedWait',
    });

    for (const badRetry of [0, -3, Number.NaN, Number.POSITIVE_INFINITY, null, undefined]) {
      const rateLimitedFallback = classifyAudioMiniPlayerError('error', 'rate-limited', badRetry);
      expect(rateLimitedFallback.isRetryableError).toBe(true);
      expect(rateLimitedFallback.retryAfterSeconds).toBeNull();
      expect(rateLimitedFallback.messageKey).toBe('meetings.detail.error.rateLimited');
    }

    // Fail closed on unknown or missing errorReason when status === 'error'.
    for (const unknownReason of [null, undefined, '', 'future-unknown-code']) {
      const unknownState = classifyAudioMiniPlayerError('error', unknownReason, 12);
      expect(unknownState).toEqual({
        hasError: true,
        isPermanentError: false,
        isRetryableError: true,
        isUnknownError: true,
        retryAfterSeconds: null,
        messageKey: 'meetings.detail.audio.playbackError',
      });
    }

    expect(canTriggerAudioRetry(true, true)).toBe(false);
    expect(canTriggerAudioRetry(false, false)).toBe(false);
    expect(canTriggerAudioRetry(false, true)).toBe(true);
  });
});

describe('AudioMiniPlayerCard rendered behavior and a11y (#10587)', () => {
  it('renders finite progress width, ARIA values, and rate label when snapshot contains NaN/Infinity', () => {
    const driver = createCardDriver();
    const tree = driver.render(
      makeProps({
        snapshot: makeSnapshot({
          currentSeconds: Number.NaN,
          durationSeconds: Number.POSITIVE_INFINITY,
          rate: Number.POSITIVE_INFINITY as unknown as MeetingPlaybackRate,
        }),
        durationHintSeconds: Number.NaN,
      }),
    );

    const track = findSeekTrack(tree);
    expect(track.props['disabled']).toBe(true);
    expect(track.props['accessibilityValue']).toEqual({
      min: 0,
      max: 0,
      now: 0,
      text: '00:00 / --:--',
    });

    const fillViews = findViews(track).filter((el) => {
      const style = el.props['style'] as Record<string, unknown> | undefined;
      return style && typeof style['width'] === 'string';
    });
    expect(fillViews).toHaveLength(1);
    const fillStyle = fillViews[0]?.props['style'] as Record<string, unknown> | undefined;
    expect(fillStyle?.['width']).toBe('0%');

    const speedBtn = findActionButtons(tree).find((el) =>
      String(el.props['accessibilityLabel']).includes('1x'),
    );
    expect(speedBtn).toBeDefined();
  });

  it('preserves playback across whitespace/UUID case differences and isolates other meetings', () => {
    const driver = createCardDriver();
    const sameMeetingTree = driver.render(
      makeProps({
        meetingId: `  ${MEETING_A_UPPER}  `,
        snapshot: makeSnapshot({
          meetingId: MEETING_A_LOWER,
          status: 'playing',
          currentSeconds: 60,
          durationSeconds: 120,
        }),
      }),
    );
    expect(findSeekTrack(sameMeetingTree).props['accessibilityValue']).toEqual({
      min: 0,
      max: 120,
      now: 60,
      text: '01:00 / 02:00',
    });

    const otherMeetingTree = driver.render(
      makeProps({
        meetingId: MEETING_B,
        snapshot: makeSnapshot({
          meetingId: MEETING_A_LOWER,
          status: 'playing',
          currentSeconds: 60,
          durationSeconds: 120,
        }),
      }),
    );
    expect(findSeekTrack(otherMeetingTree).props['accessibilityValue']).toEqual({
      min: 0,
      max: 0,
      now: 0,
      text: '00:00 / --:--',
    });
  });

  it('guards track onLayout/onPress and resets stale trackWidthRef on offline transition and unmount', () => {
    const driver = createCardDriver();
    const onSeekTo = vi.fn();

    // Valid layout allows finite track taps.
    const onlineTree = driver.render(makeProps({ onSeekTo }));
    const track = findSeekTrack(onlineTree);
    invokeLayout(track, 200);
    invokePress(track, { nativeEvent: { locationX: 100 } });
    expect(onSeekTo).toHaveBeenCalledTimes(1);
    expect(onSeekTo).toHaveBeenLastCalledWith(60);

    // Non-finite locationX is ignored.
    invokePress(track, { nativeEvent: { locationX: Number.NaN } });
    invokePress(track, { nativeEvent: { locationX: Number.POSITIVE_INFINITY } });
    expect(onSeekTo).toHaveBeenCalledTimes(1);

    // Non-finite or non-positive layout width clears trackWidthRef.
    invokeLayout(track, Number.NaN);
    invokePress(track, { nativeEvent: { locationX: 100 } });
    expect(onSeekTo).toHaveBeenCalledTimes(1);

    invokeLayout(track, 0);
    invokePress(track, { nativeEvent: { locationX: 100 } });
    expect(onSeekTo).toHaveBeenCalledTimes(1);

    // Re-measure, then go offline and come back online: stale width must be reset to 0.
    invokeLayout(track, 200);
    driver.render(makeProps({ isOffline: true, onSeekTo }));
    const reconnectedTree = driver.render(makeProps({ isOffline: false, onSeekTo }));
    const reconnectedTrack = findSeekTrack(reconnectedTree);
    invokePress(reconnectedTrack, { nativeEvent: { locationX: 100 } });
    expect(onSeekTo).toHaveBeenCalledTimes(1);

    // Fresh layout during offline -> online commit before passive effects flush must NOT be wiped to 0.
    driver.render(makeProps({ isOffline: true, onSeekTo }));
    const fabricReconnectTree = driver.renderWithoutEffects(makeProps({ isOffline: false, onSeekTo }));
    const fabricTrack = findSeekTrack(fabricReconnectTree);
    invokeLayout(fabricTrack, 400);
    driver.flushEffects();
    invokePress(fabricTrack, { nativeEvent: { locationX: 100 } });
    expect(onSeekTo).toHaveBeenCalledTimes(2);
    expect(onSeekTo).toHaveBeenLastCalledWith(30);

    // Unmount resets trackWidthRef.current to 0.
    const trackWidthRef = hookDriver.refs[0] as { current: number } | undefined;
    expect(trackWidthRef?.current).toBe(400);
    driver.unmount();
    expect(trackWidthRef?.current).toBe(0);
  });

  it('ignores track taps and accessibility actions when effectiveDuration <= 0 or controlsDisabled is true', () => {
    const driver = createCardDriver();
    const onSeekTo = vi.fn();

    const activeTree = driver.render(makeProps({ onSeekTo }));
    invokeLayout(findSeekTrack(activeTree), 200);

    const zeroDurTree = driver.render(
      makeProps({
        onSeekTo,
        snapshot: makeSnapshot({ durationSeconds: 0, currentSeconds: 0 }),
        durationHintSeconds: null,
      }),
    );
    const zeroDurTrack = findSeekTrack(zeroDurTree);
    invokePress(zeroDurTrack, { nativeEvent: { locationX: 100 } });
    (zeroDurTrack.props['onAccessibilityAction'] as (e: { nativeEvent: { actionName: string } }) => void)({
      nativeEvent: { actionName: 'increment' },
    });
    expect(onSeekTo).not.toHaveBeenCalled();

    const loadingTree = driver.render(
      makeProps({
        onSeekTo,
        snapshot: makeSnapshot({ status: 'loading', durationSeconds: 120 }),
      }),
    );
    const loadingTrack = findSeekTrack(loadingTree);
    invokePress(loadingTrack, { nativeEvent: { locationX: 100 } });
    (loadingTrack.props['onAccessibilityAction'] as (e: { nativeEvent: { actionName: string } }) => void)({
      nativeEvent: { actionName: 'increment' },
    });
    expect(onSeekTo).not.toHaveBeenCalled();
  });

  it('re-checks controlsDisabled inside Play/Pause, Rewind, Forward, Speed, and Follow handlers', () => {
    const driver = createCardDriver();
    const callbacks = {
      onTogglePlayPause: vi.fn(),
      onSkipBackward: vi.fn(),
      onSkipForward: vi.fn(),
      onCycleRate: vi.fn(),
      onToggleAutoFollow: vi.fn(),
      onSeekTo: vi.fn(),
    };

    const disabledSnapshots: readonly MeetingAudioSnapshot[] = [
      makeSnapshot({ status: 'loading' }),
      makeSnapshot({ status: 'error', errorReason: 'auth' }),
      makeSnapshot({ status: 'error', errorReason: null }),
      makeSnapshot({
        status: 'error',
        errorReason: 'unexpected-reason' as unknown as MeetingAudioErrorReason,
      }),
    ];

    for (const snapshot of disabledSnapshots) {
      const tree = driver.render(makeProps({ ...callbacks, snapshot }));
      const buttons = findActionButtons(tree);
      expect(buttons).toHaveLength(5);
      for (const btn of buttons) {
        expect(btn.props['disabled']).toBe(true);
        const state = btn.props['accessibilityState'] as Record<string, unknown>;
        expect(state['disabled']).toBe(true);
        invokePress(btn);
      }
      invokePress(findSeekTrack(tree), { nativeEvent: { locationX: 50 } });
    }

    expect(callbacks.onTogglePlayPause).not.toHaveBeenCalled();
    expect(callbacks.onSkipBackward).not.toHaveBeenCalled();
    expect(callbacks.onSkipForward).not.toHaveBeenCalled();
    expect(callbacks.onCycleRate).not.toHaveBeenCalled();
    expect(callbacks.onToggleAutoFollow).not.toHaveBeenCalled();
    expect(callbacks.onSeekTo).not.toHaveBeenCalled();

    // Enabled playback invokes each handler cleanly.
    const enabledTree = driver.render(makeProps({ ...callbacks, snapshot: makeSnapshot({ status: 'playing' }) }));
    const enabledButtons = findActionButtons(enabledTree);
    for (const btn of enabledButtons) {
      expect(btn.props['disabled']).toBe(false);
      invokePress(btn);
    }
    expect(callbacks.onTogglePlayPause).toHaveBeenCalledTimes(1);
    expect(callbacks.onSkipBackward).toHaveBeenCalledTimes(1);
    expect(callbacks.onSkipForward).toHaveBeenCalledTimes(1);
    expect(callbacks.onCycleRate).toHaveBeenCalledTimes(1);
    expect(callbacks.onToggleAutoFollow).toHaveBeenCalledTimes(1);
  });

  it('fails closed on unknown errorReason with retryable fallback and formats normalized retryAfterSeconds', () => {
    const driver = createCardDriver();
    const onRetry = vi.fn();

    // Permanent auth error disables controls and renders no retry button.
    const authTree = driver.render(
      makeProps({
        snapshot: makeSnapshot({ status: 'error', errorReason: 'auth' }),
        onRetry,
      }),
    );
    expect(findBodyTexts(authTree)).toContain(t('meetings.detail.audio.forbidden'));
    expect(findSecondaryButtons(authTree)).toHaveLength(0);

    // Unknown errorReason disables all playback controls and shows retryable fallback.
    const unknownTree = driver.render(
      makeProps({
        snapshot: makeSnapshot({ status: 'error', errorReason: null }),
        onRetry,
      }),
    );
    expect(findBodyTexts(unknownTree)).toContain(t('meetings.detail.audio.playbackError'));
    const retryBtns = findSecondaryButtons(unknownTree);
    expect(retryBtns).toHaveLength(1);
    expect(retryBtns[0]?.props['disabled']).toBe(false);
    invokePress(retryBtns[0]);
    expect(onRetry).toHaveBeenCalledTimes(1);

    // Rate-limited with fractional positive seconds rounds up with Math.ceil.
    const rateLimitedTree = driver.render(
      makeProps({
        snapshot: makeSnapshot({ status: 'error', errorReason: 'rate-limited', retryAfterSeconds: 2.1 }),
        onRetry,
      }),
    );
    expect(findBodyTexts(rateLimitedTree)).toContain(
      t('meetings.detail.error.rateLimitedWait', { seconds: '3' }),
    );
    expect(findSecondaryButtons(rateLimitedTree)).toHaveLength(1);

    // Rate-limited with non-finite/non-positive seconds omits malformed seconds string.
    const rateLimitedNaNTree = driver.render(
      makeProps({
        snapshot: makeSnapshot({
          status: 'error',
          errorReason: 'rate-limited',
          retryAfterSeconds: Number.NaN,
        }),
        onRetry,
      }),
    );
    expect(findBodyTexts(rateLimitedNaNTree)).toContain(t('meetings.detail.error.rateLimited'));
  });

  it('reflects isLoading and playing+isBuffering in accessibilityState.busy', () => {
    const driver = createCardDriver();

    const loadingTree = driver.render(
      makeProps({ snapshot: makeSnapshot({ status: 'loading', isBuffering: false }) }),
    );
    const loadingPlayBtn = findActionButtons(loadingTree)[0];
    const loadingA11y = loadingPlayBtn?.props['accessibilityState'] as
      | Record<string, unknown>
      | undefined;
    expect(loadingA11y?.['busy']).toBe(true);
    expect(findActivityIndicators(loadingPlayBtn)).toHaveLength(1);

    const bufferingTree = driver.render(
      makeProps({ snapshot: makeSnapshot({ status: 'playing', isBuffering: true }) }),
    );
    const bufferingPlayBtn = findActionButtons(bufferingTree)[0];
    const bufferingA11y = bufferingPlayBtn?.props['accessibilityState'] as
      | Record<string, unknown>
      | undefined;
    expect(bufferingA11y?.['busy']).toBe(true);
    expect(findActivityIndicators(bufferingPlayBtn)).toHaveLength(1);

    const playingTree = driver.render(
      makeProps({ snapshot: makeSnapshot({ status: 'playing', isBuffering: false }) }),
    );
    const playingPlayBtn = findActionButtons(playingTree)[0];
    const playingA11y = playingPlayBtn?.props['accessibilityState'] as
      | Record<string, unknown>
      | undefined;
    expect(playingA11y?.['busy']).toBe(false);
    expect(findActivityIndicators(playingPlayBtn)).toHaveLength(0);

    const pausedBufferingTree = driver.render(
      makeProps({ snapshot: makeSnapshot({ status: 'paused', isBuffering: true }) }),
    );
    const pausedPlayBtn = findActionButtons(pausedBufferingTree)[0];
    const pausedA11y = pausedPlayBtn?.props['accessibilityState'] as
      | Record<string, unknown>
      | undefined;
    expect(pausedA11y?.['busy']).toBe(false);
    expect(findActivityIndicators(pausedPlayBtn)).toHaveLength(0);
  });

  it('adds alert/live-region roles on offline and error banners, hides duplicate clock text, and preserves 48px targets', () => {
    const driver = createCardDriver();

    // Offline banner alert container.
    const offlineTree = driver.render(makeProps({ isOffline: true }));
    const offlineAlerts = findViews(offlineTree).filter(
      (el) =>
        el.props['accessibilityRole'] === 'alert' && el.props['accessibilityLiveRegion'] === 'polite',
    );
    expect(offlineAlerts).toHaveLength(1);
    expect(findBanners(offlineAlerts[0])).toHaveLength(1);
    expect(findBodyTexts(offlineAlerts[0])).toContain(t('meetings.detail.audio.offline'));

    // Error banner alert container keeps Retry button as sibling outside alert wrapper.
    const errorTree = driver.render(
      makeProps({ snapshot: makeSnapshot({ status: 'error', errorReason: 'playback-error' }) }),
    );
    const errorAlerts = findViews(errorTree).filter(
      (el) =>
        el.props['accessibilityRole'] === 'alert' && el.props['accessibilityLiveRegion'] === 'polite',
    );
    expect(errorAlerts).toHaveLength(1);
    expect(findBanners(errorAlerts[0])).toHaveLength(1);
    expect(findSecondaryButtons(errorAlerts[0])).toHaveLength(0);
    expect(findSecondaryButtons(errorTree)).toHaveLength(1);

    // Duplicate numeric clock text hidden from screen readers while adjustable slider exposes accessibilityValue.text.
    const clockText = findTexts(errorTree).find((el) => el.props['children'] === '00:30 / 02:00');
    expect(clockText).toBeDefined();
    expect(clockText?.props['accessibilityElementsHidden']).toBe(true);
    expect(clockText?.props['importantForAccessibility']).toBe('no');

    // Touch targets >= 48px on all interactive Pressables.
    for (const pressable of findPressables(errorTree)) {
      const style = pressable.props['style'] as Record<string, unknown>;
      expect(Number(style['minHeight'])).toBeGreaterThanOrEqual(48);
      if (pressable.props['accessibilityRole'] === 'button') {
        expect(Number(style['minWidth'])).toBeGreaterThanOrEqual(48);
      }
    }
  });

  it('keeps AudioMiniPlayerCard.tsx compliant with SPDX, hygiene, and playback-sync wiring rules', () => {
    const src = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'meetings', 'AudioMiniPlayerCard.tsx'),
      'utf8',
    );
    expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(src).not.toMatch(/[\u2014\u2013]/);
    expect(src).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
    expect(src).not.toContain('@ludy/kernel-contract');
    expect(src).not.toContain('expo-file-system');
    expect(src).not.toContain('expo-secure-store');
    expect(src).toContain('scopeAudioSnapshotForMeeting(snapshot, meetingId)');
  });
});
