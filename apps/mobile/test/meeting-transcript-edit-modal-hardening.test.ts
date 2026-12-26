// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral tests for the second hardening of the mobile MeetingTranscriptEditModal (#11506):
// 1. A late kernel error of a superseded scope, epoch or request never reaches the live session.
// 2. A cache epoch bump wipes the draft and closes; an unbound or mismatched session never opens.
// 3. Drafts are wiped before the close and revocation callbacks run, which are always the latest.
// 4. Speaker chips, inputs, counter, retry wait and start time are cleaned and bounded.
// 5. Error banners are assertive alerts.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { MeetingTranscriptSegment } from '../src/screens/meetings/model.ts';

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

const actionsMock = vi.hoisted(() => ({
  correctDraftTranscriptSegment: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const Modal = (props: Record<string, unknown>) => props;
  const Pressable = (props: Record<string, unknown>) => props;
  const ScrollView = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const TextInput = (props: Record<string, unknown>) => props;
  const View = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const LinkButton = (props: Record<string, unknown>) => props;
  const PrimaryButton = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const Title = (props: Record<string, unknown>) => props;
  return {
    Modal,
    Pressable,
    ScrollView,
    Text,
    TextInput,
    View,
    Banner,
    Body,
    LinkButton,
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

vi.mock('react-native', () => ({
  Modal: stubComponents.Modal,
  Pressable: stubComponents.Pressable,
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
  Banner: stubComponents.Banner,
  Body: stubComponents.Body,
  LinkButton: stubComponents.LinkButton,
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
  }),
}));

vi.mock('../src/screens/meetings/actions.ts', () => ({
  correctDraftTranscriptSegment: (...args: unknown[]) =>
    actionsMock.correctDraftTranscriptSegment(...args),
}));

const {
  MeetingTranscriptEditModal,
  buildSpeakerQuickPicks,
  countTranscriptDraftChars,
  isStrictBoundUser,
  safeRetryAfterSeconds,
  safeStartSeconds,
  sanitizeTranscriptDraftText,
} = await import('../src/screens/meetings/MeetingTranscriptEditModal.tsx');

type ModalProps = Parameters<typeof MeetingTranscriptEditModal>[0];

const t = createTranslator('vi');
const SERVER = 'https://api.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const SEGMENT_1 = '00000000-0000-4000-8000-000000000301';
const ORIGINAL_TEXT = 'Doanh thu thang nay tang nhe';
const ORIGINAL_SPEAKER = 'Speaker 1';
const MOBILE_ROOT = join(import.meta.dirname, '..');

function makeSegment(overrides: Partial<MeetingTranscriptSegment> = {}): MeetingTranscriptSegment {
  return {
    id: SEGMENT_1,
    text: ORIGINAL_TEXT,
    speakerLabel: ORIGINAL_SPEAKER,
    startSeconds: 65,
    stage: 'draft',
    ...overrides,
  } as unknown as MeetingTranscriptSegment;
}

function makeProps(overrides: Partial<ModalProps> = {}): ModalProps {
  return {
    visible: true,
    meetingId: MEETING_1,
    segment: makeSegment(),
    existingLabels: [ORIGINAL_SPEAKER, 'Chi Lan', 'Anh Minh'],
    transcriptStage: 'draft',
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'owner',
    isRecorder: true,
    isReadOnly: false,
    onClose: vi.fn(),
    onCorrected: vi.fn(),
    onSegmentGone: vi.fn(),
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

function inputs(tree: ReactNode) {
  const all = findElementsByType(tree, stubComponents.TextInput);
  const speaker = all.find(
    (el) => el.props['accessibilityLabel'] === t('meetings.detail.transcriptEdit.speakerLabel'),
  );
  const text = all.find(
    (el) => el.props['accessibilityLabel'] === t('meetings.detail.transcriptEdit.textLabel'),
  );
  if (!speaker || !text) throw new Error('Expected both transcript edit inputs');
  return { speaker, text };
}

function saveButton(tree: ReactNode) {
  const found = findElementsByType(tree, stubComponents.PrimaryButton)[0];
  if (!found) throw new Error('Expected the save button');
  return found;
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
    const tree = MeetingTranscriptEditModal(props) as ReactElement<Record<string, unknown>>;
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
    if (safety >= 25) throw new Error('MeetingTranscriptEditModal did not converge');
    return tree;
  }

  function flushDirty(): ReactElement<Record<string, unknown>> {
    if (!latestProps) throw new Error('Cannot flush before initial render');
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      renderOnce(latestProps);
    }
    if (!latestTree) throw new Error('Missing rendered tree');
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
    if (!latestTree) throw new Error('Missing rendered tree');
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

  return { render, flushDirty, settle, unmount };
}

function editDraft(driver: ReturnType<typeof createModalDriver>, tree: ReactNode, text: string) {
  const onChangeText = inputs(tree).text.props['onChangeText'] as (next: string) => void;
  onChangeText(text);
  return driver.flushDirty();
}

type ActionDeps = { onKernelError: (err: unknown) => void };

function modalVisible(tree: ReactNode): unknown {
  return findElementsByType(tree, stubComponents.Modal)[0]?.props['visible'];
}

function press(el: ReactElement<Record<string, unknown>>) {
  (el.props['onPress'] as () => void)();
}

const EDITED = 'Doanh thu thang nay tang manh';

describe('MeetingTranscriptEditModal hardening (#11506)', () => {
  let activeDriver: ReturnType<typeof createModalDriver> | null = null;

  function reset() {
    activeDriver?.unmount();
    activeDriver = null;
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
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.listeners.clear();
    runtimeHarness.reportKernelError.mockReset();
    actionsMock.correctDraftTranscriptSegment.mockReset();
  }

  function open(overrides: Partial<ModalProps> = {}) {
    const props = makeProps(overrides);
    const driver = createModalDriver();
    activeDriver = driver;
    return { props, driver, tree: driver.render(props) as ReactNode };
  }

  beforeEach(reset);
  afterEach(reset);

  it('reports a kernel error of the current request to the session', async () => {
    const { driver, tree } = open();
    const err = new Error('401');
    actionsMock.correctDraftTranscriptSegment.mockImplementationOnce(async (deps: ActionDeps) => {
      deps.onKernelError(err);
      return { ok: false, reason: 'refused' };
    });
    press(saveButton(editDraft(driver, tree, EDITED)));
    await driver.settle();
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledWith(err);
  });

  it('never reports a late kernel error after an org switch, epoch bump, hide or unmount', async () => {
    const cases: Record<string, (d: ReturnType<typeof createModalDriver>, p: ModalProps) => void> = {
      org: () => {
        runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
      },
      user: () => {
        runtimeHarness.boundUserId = USER_2;
      },
      epoch: () => {
        runtimeHarness.epoch = 2;
      },
      hide: (d, p) => {
        d.render({ ...p, visible: false });
      },
      unmount: (d) => d.unmount(),
    };
    for (const [name, supersede] of Object.entries(cases)) {
      reset();
      const { props, driver, tree } = open();
      const deferred = createDeferred<unknown>();
      actionsMock.correctDraftTranscriptSegment.mockReturnValueOnce(deferred.promise);
      press(saveButton(editDraft(driver, tree, EDITED)));
      const deps = actionsMock.correctDraftTranscriptSegment.mock.calls[0]?.[0] as ActionDeps;
      supersede(driver, props);
      deps.onKernelError(new Error('401'));
      deferred.resolve({ ok: false, reason: 'auth' });
      await driver.settle();
      expect(runtimeHarness.reportKernelError, name).not.toHaveBeenCalled();
      expect(props.onScopeRevoked, name).not.toHaveBeenCalled();
    }
  });

  it('wipes the draft and closes once when the cache epoch bumps for the same tenant', () => {
    const { props, driver, tree } = open();
    editDraft(driver, tree, 'Ban nhap nhay cam');
    runtimeHarness.epoch = 2;
    runtimeHarness.emitSessionChange();
    const after = driver.flushDirty();
    expect(inputs(after).text.props['value']).toBe('');
    expect(inputs(after).speaker.props['value']).toBe('');
    expect(props.onClose).toHaveBeenCalledTimes(1);

    runtimeHarness.emitSessionChange();
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the draft on a session event that changes nothing', () => {
    const { props, driver, tree } = open();
    editDraft(driver, tree, EDITED);
    runtimeHarness.emitSessionChange();
    expect(inputs(driver.flushDirty()).text.props['value']).toBe(EDITED);
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('wipes and closes instead of saving a draft from before a silent epoch bump', async () => {
    const { props, driver, tree } = open();
    const edited = editDraft(driver, tree, EDITED);
    runtimeHarness.epoch = 2;
    press(saveButton(edited));
    const after = await driver.settle();
    expect(actionsMock.correctDraftTranscriptSegment).not.toHaveBeenCalled();
    expect(inputs(after).text.props['value']).toBe('');
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('opens only for the bound active tenant and holds no draft otherwise', () => {
    expect(modalVisible(open().tree)).toBe(true);

    const cases: Array<() => Partial<ModalProps>> = [
      () => {
        runtimeHarness.boundUserId = null;
        return {};
      },
      () => {
        runtimeHarness.boundUserId = null;
        return { userId: null };
      },
      () => {
        runtimeHarness.boundUserId = USER_2;
        return {};
      },
      () => {
        runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
        return {};
      },
    ];
    for (const prepare of cases) {
      reset();
      const { tree } = open(prepare());
      expect(modalVisible(tree)).toBe(false);
      expect(inputs(tree).text.props['value']).toBe('');
      expect(inputs(tree).speaker.props['value']).toBe('');
    }
    expect(isStrictBoundUser('  ', '  ')).toBe(false);
  });

  it('fills the draft once a late user binding makes the session match', () => {
    runtimeHarness.boundUserId = null;
    const { props, driver } = open();
    runtimeHarness.boundUserId = USER_1;
    const tree = driver.render(props);
    expect(modalVisible(tree)).toBe(true);
    expect(inputs(tree).text.props['value']).toBe(ORIGINAL_TEXT);
  });

  it('wipes the draft before closing and calls the latest revocation callbacks', async () => {
    const cases = [
      ['module-disabled', 'onScopeRevoked'],
      ['auth', 'onScopeRevoked'],
      ['not-found', 'onMeetingNotFound'],
    ] as const;
    for (const [reason, callback] of cases) {
      reset();
      const statesAtClose: unknown[][] = [];
      const order: string[] = [];
      const onClose = vi.fn(() => {
        statesAtClose.push([...hookDriver.states]);
        order.push('close');
      });
      const { props, driver, tree } = open({ onClose });
      const deferred = createDeferred<unknown>();
      actionsMock.correctDraftTranscriptSegment.mockReturnValueOnce(deferred.promise);
      press(saveButton(editDraft(driver, tree, EDITED)));
      const latest = vi.fn(() => {
        order.push(callback);
      });
      driver.render({ ...props, [callback]: latest });
      deferred.resolve({ ok: false, reason });
      await driver.settle();

      expect(order, reason).toEqual(['close', callback]);
      expect(statesAtClose[0], reason).not.toContain(EDITED);
      expect(statesAtClose[0], reason).not.toContain(ORIGINAL_SPEAKER);
      expect(props[callback], reason).not.toHaveBeenCalled();
    }
  });

  it('calls the latest onCorrected with a finite start time', async () => {
    const { props, driver, tree } = open({ segment: makeSegment({ startSeconds: Number.NaN }) });
    const deferred = createDeferred<unknown>();
    actionsMock.correctDraftTranscriptSegment.mockReturnValueOnce(deferred.promise);
    press(saveButton(editDraft(driver, tree, EDITED)));
    const latest = vi.fn();
    driver.render({ ...props, onCorrected: latest });
    deferred.resolve({ ok: true, value: {} });
    await driver.settle();
    expect(props.onCorrected).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledWith({ segmentId: SEGMENT_1, startSeconds: 0, text: EDITED });
  });

  it('cleans and deduplicates quick-pick labels', () => {
    expect(
      buildSpeakerQuickPicks([
        'Anh Tu\u0301',
        'Anh T\u00fa',
        '\u202eAnh T\u00fa\u202c',
        'Chi\u200b Lan',
        'Chi Lan',
        '\u200b\u3164',
        '   ',
        null,
      ]),
    ).toEqual(['Anh T\u00fa', 'Chi Lan']);
    expect(buildSpeakerQuickPicks(Array.from({ length: 200 }, (_, i) => `S${i}`))).toHaveLength(30);

    const { tree } = open({ existingLabels: ['Anh Tu\u0301', 'Anh T\u00fa', '\u202eChi Lan'] });
    const chips = findElementsByType(tree, stubComponents.Pressable);
    expect(chips.map((chip) => chip.props['accessibilityLabel'])).toEqual(['Anh T\u00fa', 'Chi Lan']);
  });

  it('shows cleaned inputs and does not count the cleaning as an edit', async () => {
    const segment = makeSegment({ text: 'Do\u0301ng \u202eha\u0300ng', speakerLabel: 'Chi\u200b Lan' });
    const { driver, tree } = open({ segment });
    expect(inputs(tree).text.props['value']).toBe('D\u00f3ng h\u00e0ng');
    expect(inputs(tree).speaker.props['value']).toBe('Chi Lan');

    press(saveButton(tree));
    const after = await driver.settle();
    expect(actionsMock.correctDraftTranscriptSegment).not.toHaveBeenCalled();
    expect(collectText(after)).toContain(t('meetings.detail.transcriptEdit.validation.unchanged'));

    actionsMock.correctDraftTranscriptSegment.mockResolvedValueOnce({ ok: true, value: {} });
    press(saveButton(editDraft(driver, after, EDITED)));
    await driver.settle();
    expect(actionsMock.correctDraftTranscriptSegment.mock.calls[0]?.[1]).toMatchObject({
      rawText: EDITED,
      originalSpeakerLabel: 'Chi\u200b Lan',
      rawSpeakerLabel: 'Chi\u200b Lan',
    });
  });

  it('keeps line breaks and bounds the counter, retry wait and start time', () => {
    expect(sanitizeTranscriptDraftText('A\u200b\r\nB\n\nC\u202e')).toBe('A\nB\n\nC');
    expect(sanitizeTranscriptDraftText(undefined)).toBe('');
    expect(countTranscriptDraftChars(' \u{1f600}\u{1f600} ')).toBe(2);
    expect(countTranscriptDraftChars('e\u0302\u0301')).toBe(1);

    expect(safeRetryAfterSeconds(1.2)).toBe(2);
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, null, undefined, '30']) {
      expect(safeRetryAfterSeconds(bad)).toBeNull();
    }
    expect(safeStartSeconds(65)).toBe(65);
    for (const bad of [-1, -0, Number.NaN, Number.POSITIVE_INFINITY, null, undefined, '30']) {
      expect(safeStartSeconds(bad)).toBe(0);
    }

    const { tree } = open({ segment: makeSegment({ text: '\u{1f600}\u{1f600}' }) });
    expect(collectText(tree)).toContain(
      t('meetings.detail.transcriptEdit.charCount', { count: '2', max: '4000' }),
    );
  });

  it('shows a rounded wait, or the plain message when the wait is not usable', async () => {
    const cases = [
      [1.2, t('meetings.detail.error.rateLimitedWait', { seconds: '2' })],
      [Number.NaN, null],
      [Number.POSITIVE_INFINITY, null],
    ] as const;
    for (const [retryAfterSeconds, expected] of cases) {
      reset();
      const { driver, tree } = open();
      actionsMock.correctDraftTranscriptSegment.mockResolvedValueOnce({
        ok: false,
        reason: 'rate-limited',
        retryAfterSeconds,
      });
      press(saveButton(editDraft(driver, tree, EDITED)));
      const text = collectText(await driver.settle()).join('\n');
      if (expected) expect(text).toContain(expected);
      expect(text).not.toMatch(/NaN|Infinity/);
    }
  });

  it('announces validation and save errors as assertive alerts', async () => {
    const { driver, tree } = open();
    press(saveButton(tree));
    const invalid = await driver.settle();
    actionsMock.correctDraftTranscriptSegment.mockResolvedValueOnce({ ok: false, reason: 'refused' });
    press(saveButton(editDraft(driver, invalid, EDITED)));
    const refused = await driver.settle();
    for (const shown of [invalid, refused]) {
      const banners = findElementsByType(shown, stubComponents.Banner);
      expect(banners).toHaveLength(1);
      expect(banners[0]?.props).toMatchObject({
        tone: 'danger',
        accessibilityRole: 'alert',
        accessibilityLiveRegion: 'assertive',
      });
    }
  });

  it('uses no regex syntax Hermes lacks and no contract package import', () => {
    const bs = String.fromCharCode(92);
    const forbidden = [`${bs}p{`, `${bs}P{`, '(?<' + '=', '(?<' + '!', '@ludy/' + 'kernel-contract'];
    for (const file of [
      'src/screens/meetings/MeetingTranscriptEditModal.tsx',
      'test/meeting-transcript-edit-modal-hardening.test.ts',
    ]) {
      const src = readFileSync(join(MOBILE_ROOT, file), 'utf8');
      expect(src.split('\n')[0]).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(src).not.toMatch(/[\u2013\u2014]/);
      for (const token of forbidden) expect(src).not.toContain(token);
    }
  });
});
