// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral tests for Mobile MeetingTranscriptEditModal hardening (#10424, Refs #9695):
// 1. Strict bound-user check: an unbound or mismatched session fails closed and wipes the draft.
// 2. Draft transcript text and speaker label are wiped on revocation, close and missing segment.
// 3. onSegmentGone / onCorrected are fenced by mount, scope, epoch and sequence; throws are caught.
// 4. A synchronous actingRef guard blocks Close in the same tick as Save.
// 5. Speaker quick-pick chips are disabled while read-only.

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

const { MeetingTranscriptEditModal, isStrictBoundUser } = await import(
  '../src/screens/meetings/MeetingTranscriptEditModal.tsx'
);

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

function closeButton(tree: ReactNode) {
  const found = findElementsByType(tree, stubComponents.SecondaryButton)[0];
  if (!found) throw new Error('Expected the close button');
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

describe('MeetingTranscriptEditModal hardening (#10424)', () => {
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
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.listeners.clear();
    runtimeHarness.reportKernelError.mockReset();
    actionsMock.correctDraftTranscriptSegment.mockReset();
  });

  afterEach(() => {
    activeDriver?.unmount();
    activeDriver = null;
  });

  it('requires a bound user that equals the prop user', () => {
    expect(isStrictBoundUser(USER_1, USER_1)).toBe(true);
    expect(isStrictBoundUser(USER_1, null)).toBe(false);
    expect(isStrictBoundUser(null, null)).toBe(false);
    expect(isStrictBoundUser(null, USER_1)).toBe(false);
    expect(isStrictBoundUser(USER_1, USER_2)).toBe(false);
  });

  it('refuses to save and never calls the action while the session has no bound user', async () => {
    runtimeHarness.boundUserId = null;
    const driver = createModalDriver();
    activeDriver = driver;
    let tree = driver.render(makeProps());
    tree = editDraft(driver, tree, 'Doanh thu thang nay tang manh');

    (saveButton(tree).props['onPress'] as () => void)();
    await driver.settle();

    expect(actionsMock.correctDraftTranscriptSegment).not.toHaveBeenCalled();
  });

  it('wipes the draft text and speaker label and closes when the session becomes unbound', () => {
    const props = makeProps();
    const driver = createModalDriver();
    activeDriver = driver;
    let tree = driver.render(props);
    tree = editDraft(driver, tree, 'Ban nhap nhay cam chua luu');
    expect(inputs(tree).text.props['value']).toBe('Ban nhap nhay cam chua luu');

    runtimeHarness.boundUserId = null;
    runtimeHarness.emitSessionChange();
    tree = driver.flushDirty();

    expect(inputs(tree).text.props['value']).toBe('');
    expect(inputs(tree).speaker.props['value']).toBe('');
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('wipes the draft on an org switch, a user switch and a read-only downgrade', () => {
    const cases: Array<() => void> = [
      () => {
        runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
      },
      () => {
        runtimeHarness.boundUserId = USER_2;
      },
      () => {
        runtimeHarness.sessionState = {
          status: 'active',
          serverUrl: SERVER,
          orgSlug: ORG_A,
          readOnly: true,
        };
      },
    ];
    for (const mutate of cases) {
      hookDriver.states = [];
      hookDriver.refs = [];
      hookDriver.memos = [];
      hookDriver.effects = [];
      runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
      runtimeHarness.boundUserId = USER_1;
      runtimeHarness.listeners.clear();

      const props = makeProps();
      const driver = createModalDriver();
      let tree = driver.render(props);
      tree = editDraft(driver, tree, 'Ban nhap chua luu');
      mutate();
      runtimeHarness.emitSessionChange();
      tree = driver.flushDirty();
      expect(inputs(tree).text.props['value']).toBe('');
      expect(inputs(tree).speaker.props['value']).toBe('');
      expect(props.onClose).toHaveBeenCalledTimes(1);
      driver.unmount();
    }
  });

  it('wipes the draft when the modal closes, is hidden or loses its segment', () => {
    const props = makeProps();
    const driver = createModalDriver();
    activeDriver = driver;
    let tree = driver.render(props);
    tree = editDraft(driver, tree, 'Ban nhap se bi xoa');

    (closeButton(tree).props['onPress'] as () => void)();
    tree = driver.flushDirty();
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(inputs(tree).text.props['value']).toBe('');
    expect(inputs(tree).speaker.props['value']).toBe('');

    tree = driver.render(props);
    tree = driver.render({ ...props, visible: true, segment: makeSegment({ text: 'Dong moi' }) });
    expect(inputs(tree).text.props['value']).toBe('Dong moi');
    tree = editDraft(driver, tree, 'Dong moi da sua');
    tree = driver.render({ ...props, visible: false });
    expect(inputs(tree).text.props['value']).toBe('');
    expect(inputs(tree).speaker.props['value']).toBe('');

    tree = driver.render(props);
    tree = editDraft(driver, tree, 'Dong khac da sua');
    tree = driver.render({ ...props, segment: null });
    expect(inputs(tree).text.props['value']).toBe('');
    expect(inputs(tree).speaker.props['value']).toBe('');
  });

  it('blocks Close in the same tick as Save before React re-renders', async () => {
    const deferred = createDeferred<unknown>();
    actionsMock.correctDraftTranscriptSegment.mockReturnValueOnce(deferred.promise);
    const props = makeProps();
    const driver = createModalDriver();
    activeDriver = driver;
    let tree = driver.render(props);
    tree = editDraft(driver, tree, 'Doanh thu thang nay tang manh');

    const save = saveButton(tree).props['onPress'] as () => void;
    const close = closeButton(tree).props['onPress'] as () => void;
    save();
    close();
    close();
    save();

    expect(props.onClose).not.toHaveBeenCalled();
    expect(actionsMock.correctDraftTranscriptSegment).toHaveBeenCalledTimes(1);

    deferred.resolve({ ok: true, value: {} });
    await driver.settle();
    expect(props.onCorrected).toHaveBeenCalledTimes(1);
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('ignores onCorrected and onSegmentGone after an org switch, epoch change or unmount', async () => {
    for (const reason of ['ok', 'gone'] as const) {
      for (const stale of ['org', 'epoch', 'unmount'] as const) {
        hookDriver.states = [];
        hookDriver.refs = [];
        hookDriver.memos = [];
        hookDriver.effects = [];
        runtimeHarness.epoch = 1;
        runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
        runtimeHarness.boundUserId = USER_1;
        runtimeHarness.listeners.clear();
        actionsMock.correctDraftTranscriptSegment.mockReset();

        const deferred = createDeferred<unknown>();
        actionsMock.correctDraftTranscriptSegment.mockReturnValueOnce(deferred.promise);
        const props = makeProps();
        const driver = createModalDriver();
        let tree = driver.render(props);
        tree = editDraft(driver, tree, 'Doanh thu thang nay tang manh');
        (saveButton(tree).props['onPress'] as () => void)();

        if (stale === 'org') {
          runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
        } else if (stale === 'epoch') {
          runtimeHarness.epoch = 2;
        } else {
          driver.unmount();
        }

        deferred.resolve(
          reason === 'ok'
            ? { ok: true, value: {} }
            : { ok: false, reason: 'transcript-segment-not-found' },
        );
        await driver.settle();

        expect(props.onCorrected).not.toHaveBeenCalled();
        expect(props.onSegmentGone).not.toHaveBeenCalled();
        driver.unmount();
      }
    }
  });

  it('calls onSegmentGone for the current request and swallows its rejection', async () => {
    actionsMock.correctDraftTranscriptSegment.mockResolvedValueOnce({
      ok: false,
      reason: 'transcript-segment-not-found',
    });
    const onSegmentGone = vi.fn(() => Promise.reject(new Error('refresh failed')));
    const props = makeProps({ onSegmentGone });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const driver = createModalDriver();
      activeDriver = driver;
      let tree = driver.render(props);
      tree = editDraft(driver, tree, 'Doanh thu thang nay tang manh');
      (saveButton(tree).props['onPress'] as () => void)();
      await driver.settle();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(onSegmentGone).toHaveBeenCalledTimes(1);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('catches a throwing action or onCorrected and shows an inline error, then allows a retry', async () => {
    actionsMock.correctDraftTranscriptSegment.mockRejectedValueOnce(new Error('boom'));
    const props = makeProps();
    const driver = createModalDriver();
    activeDriver = driver;
    let tree = driver.render(props);
    tree = editDraft(driver, tree, 'Doanh thu thang nay tang manh');

    (saveButton(tree).props['onPress'] as () => void)();
    tree = await driver.settle();
    const refused = t('meetings.detail.transcriptEdit.error.unexpected');
    expect(collectText(tree)).toContain(refused);
    expect(saveButton(tree).props['disabled']).toBe(false);
    expect(props.onClose).not.toHaveBeenCalled();

    actionsMock.correctDraftTranscriptSegment.mockResolvedValueOnce({ ok: true, value: {} });
    const onCorrected = vi.fn(() => Promise.reject(new Error('refresh failed')));
    tree = driver.render({ ...props, onCorrected });
    (saveButton(tree).props['onPress'] as () => void)();
    tree = await driver.settle();
    expect(onCorrected).toHaveBeenCalledTimes(1);
    expect(collectText(tree)).toContain(refused);
    expect(props.onClose).not.toHaveBeenCalled();
    expect(saveButton(tree).props['disabled']).toBe(false);
  });

  it('disables speaker quick-pick chips while read-only', () => {
    const driver = createModalDriver();
    activeDriver = driver;
    let tree = driver.render(makeProps());
    const editableChips = findElementsByType(tree, stubComponents.Pressable);
    expect(editableChips.length).toBeGreaterThan(1);
    for (const chip of editableChips) {
      expect(chip.props['disabled']).toBe(false);
    }

    tree = driver.render(makeProps({ isReadOnly: true }));
    const chips = findElementsByType(tree, stubComponents.Pressable);
    expect(chips.length).toBeGreaterThan(1);
    for (const chip of chips) {
      expect(chip.props['disabled']).toBe(true);
      expect((chip.props['accessibilityState'] as { disabled: boolean }).disabled).toBe(true);
    }
  });

  it('keeps SPDX line 1, no em or en dashes and no coworker chat buttons', () => {
    const src = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingTranscriptEditModal.tsx'),
      'utf8',
    );
    const testSrc = readFileSync(
      join(MOBILE_ROOT, 'test/meeting-transcript-edit-modal.test.ts'),
      'utf8',
    );
    expect(src.split('\n')[0]).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
    expect(src).not.toMatch(/[\u2013\u2014]/);
    expect(testSrc).not.toMatch(/[\u2013\u2014]/);
    expect(src).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/);
  });
});
