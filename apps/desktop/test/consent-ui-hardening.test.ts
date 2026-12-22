// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for apps/desktop/src/capture/ui/consent-ui.ts (#10527, #10757).
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { RECORDING_NOTICE } from '../src/capture/consent.ts';
import {
  bootConsentUi,
  cleanOfferedWindowTitle,
  cleanSingleLine,
  consentStartBlocker,
  formatConsentAgendaCountdown,
  formatConsentClock,
  formatConsentOptionsSummary,
  formatMeetingStamp,
  isValidHttpsJoinUrl,
  resolveQuickTitleLanguage,
  type ConsentViewState,
} from '../src/capture/ui/consent-ui.ts';

interface FakeOption {
  value: string;
  textContent: string;
  hidden?: boolean;
  disabled?: boolean;
  dataset: Record<string, string>;
  remove?: () => void;
}

interface FakeEvent {
  preventDefault(): void;
  key?: string;
  isComposing?: boolean;
  keyCode?: number;
  defaultPrevented?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

type FakeListener = (ev: FakeEvent) => void;

const REQUIRED_ELEMENT_IDS = [
  'consent-form',
  'window-select',
  'agenda-wrap',
  'agenda-select',
  'suggest-box',
  'suggest-title',
  'suggest-detail',
  'suggest-yes',
  'suggest-no',
  'agenda-hint',
  'title-input',
  'join-url-input',
  'consent-method',
  'notice-text',
  'lang-toggle',
  'copy-notice',
  'copy-status',
  'consent-agreed',
  'live-notes',
  'fallback-box',
  'fallback-text',
  'fallback-confirm',
  'error-box',
  'refresh-btn',
  'cancel-btn',
  'submit-btn',
] as const;

const OPTIONAL_ELEMENT_IDS = [
  'heading',
  'quick-title',
  'window-title-fill-wrap',
  'window-title-fill',
  'window-title-preview',
  'summary-template-select',
  'consent-options-summary',
  'meeting-lang-vi',
  'meeting-lang-en',
  'meeting-vis-attendees',
  'meeting-vis-org',
  'link-targets-wrap',
  'project-wrap',
  'project-select',
  'party-wrap',
  'party-select',
  'consent-strict-wrap',
  'mac-settings-btn',
  'start-readiness-hint',
] as const;

function makeTrackedElement() {
  const listeners = new Map<string, Set<FakeListener>>();
  const classes = new Set<string>();
  const attrs = new Map<string, string>();
  const children: FakeOption[] = [];
  const containedElements = new Set<unknown>();
  let curValue = '';
  let focused = false;
  let replaceChildrenCalls = 0;
  let innerHtmlWrites = 0;

  return {
    textContent: '',
    checked: false,
    disabled: false,
    dataset: {} as Record<string, string>,
    focused: () => focused,
    resetFocus: () => {
      focused = false;
    },
    addContained: (el: unknown) => {
      containedElements.add(el);
    },
    contains: (el: unknown) => containedElements.has(el),
    replaceChildrenCalls: () => replaceChildrenCalls,
    innerHtmlWrites: () => innerHtmlWrites,
    listenerCount: (type?: string) => {
      if (type !== undefined) return listeners.get(type)?.size ?? 0;
      let total = 0;
      for (const set of listeners.values()) total += set.size;
      return total;
    },
    setAttribute: (k: string, v: string) => attrs.set(k, v),
    removeAttribute: (k: string) => attrs.delete(k),
    getAttribute: (k: string) => attrs.get(k) ?? null,
    classList: {
      add: (c: string) => classes.add(c),
      remove: (c: string) => classes.delete(c),
      contains: (c: string) => classes.has(c),
    },
    set innerHTML(_v: string) {
      innerHtmlWrites += 1;
      children.length = 0;
      curValue = '';
    },
    replaceChildren(...nodes: FakeOption[]) {
      replaceChildrenCalls += 1;
      children.length = 0;
      children.push(...nodes);
      curValue = '';
    },
    appendChild(opt: FakeOption) {
      children.push(opt);
    },
    insertBefore(opt: FakeOption) {
      children.unshift(opt);
    },
    get firstChild() {
      return children[0] ?? null;
    },
    get options() {
      return children;
    },
    get selectedOptions() {
      return children.filter((c) => c.value === curValue);
    },
    get value() {
      return curValue;
    },
    set value(v: string) {
      curValue = v;
    },
    focus() {
      focused = true;
    },
    addEventListener(type: string, cb: FakeListener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set<FakeListener>();
        listeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: FakeListener) {
      listeners.get(type)?.delete(cb);
    },
    dispatch(type: string, extra?: Partial<FakeEvent>) {
      let prevented = false;
      for (const cb of Array.from(listeners.get(type) ?? [])) {
        cb({
          preventDefault() {
            prevented = true;
          },
          ...extra,
        });
      }
      return prevented;
    },
  };
}

type TrackedElement = ReturnType<typeof makeTrackedElement>;

function makeDefaultState(overrides: Partial<ConsentViewState> = {}): ConsentViewState {
  return {
    busy: false,
    error: null,
    systemFallbackRequired: false,
    windows: [{ hwnd: '1', pid: 101, client: 'zoom', appName: 'Zoom', title: 'Họp sản phẩm - Zoom' }],
    agendaEnabled: true,
    agendaEvents: [
      {
        id: 'ev-1',
        title: 'Họp giao ban tuần',
        startsAt: '2026-12-18T10:00:00.000Z',
        endsAt: '2026-12-18T10:30:00.000Z',
        joinHost: 'meet.google.com',
      },
    ],
    suggestedEventId: 'ev-1',
    summaryTemplate: 'general',
    linkTargets: {
      projects: [{ id: 'proj-1', name: 'Dự án Alpha' }],
      parties: [{ id: 'party-1', name: 'Khách hàng Beta' }],
    },
    noticeVersion: RECORDING_NOTICE.version,
    noticeText: RECORDING_NOTICE.text,
    ...overrides,
  };
}

function makeHarness(options?: {
  omitIds?: readonly string[];
  consentInit?: () => Promise<unknown>;
  consentRefreshWindows?: () => Promise<ConsentViewState['windows']>;
  consentRefreshAgenda?: () => Promise<{ events: ConsentViewState['agendaEvents']; suggestedId: string | null }>;
  consentRefreshLinkTargets?: () => Promise<NonNullable<ConsentViewState['linkTargets']>>;
  consentCopyNotice?: (language: 'vi' | 'en') => Promise<void>;
  consentStart?: (
    draft: Record<string, unknown>,
  ) => Promise<{ ok: boolean; error?: string; systemFallbackRequired?: boolean; macAudioSettingsAvailable?: boolean }>;
  consentCancel?: () => Promise<void>;
  openMacAudioSettings?: () => Promise<void>;
}) {
  const omit = new Set(options?.omitIds ?? []);
  const byId = new Map<string, TrackedElement>();
  for (const id of [...REQUIRED_ELEMENT_IDS, ...OPTIONAL_ELEMENT_IDS]) {
    if (!omit.has(id)) {
      byId.set(id, makeTrackedElement());
    }
  }

  const templateSelect = byId.get('summary-template-select');
  if (templateSelect) {
    for (const code of ['general', 'briefing', 'customer', 'supplier', 'one_on_one']) {
      templateSelect.appendChild({ value: code, textContent: code, dataset: {} });
    }
    templateSelect.value = 'general';
  }
  const langVi = byId.get('meeting-lang-vi');
  if (langVi) langVi.checked = true;
  const visAttendees = byId.get('meeting-vis-attendees');
  if (visAttendees) visAttendees.checked = true;

  const consentMethodEl = byId.get('consent-method');
  if (consentMethodEl) {
    consentMethodEl.appendChild({ value: 'told_at_start', textContent: 'told_at_start', dataset: {} });
    consentMethodEl.appendChild({ value: 'in_call_chat', textContent: 'in_call_chat', dataset: {} });
    consentMethodEl.value = 'told_at_start';
  }

  const defaultState = makeDefaultState();
  const winListeners = new Map<string, Set<FakeListener>>();
  const stateSubscribers = new Set<(s: unknown) => void>();
  let unsubCalls = 0;
  let onConsentStateCalls = 0;
  let initCalls = 0;
  const startDrafts: Record<string, unknown>[] = [];

  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const prevDocument = g.document;

  const docMock = {
    documentElement: { lang: 'vi' },
    activeElement: null as unknown,
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: () => ({ value: '', textContent: '', dataset: {} }),
  };
  g.document = docMock;

  g.window = {
    ludyDesktopBridge: {
      consentInit: () => {
        initCalls += 1;
        return options?.consentInit ? options.consentInit() : Promise.resolve(defaultState);
      },
      consentRefreshWindows: options?.consentRefreshWindows ?? (async () => [...defaultState.windows]),
      consentRefreshAgenda:
        options?.consentRefreshAgenda ??
        (async () => ({ events: [...defaultState.agendaEvents], suggestedId: defaultState.suggestedEventId ?? null })),
      ...(options?.consentRefreshLinkTargets ? { consentRefreshLinkTargets: options.consentRefreshLinkTargets } : {}),
      consentCopyNotice: options?.consentCopyNotice ?? (async () => undefined),
      consentStart: (draft: Record<string, unknown>) => {
        startDrafts.push(draft);
        return options?.consentStart ? options.consentStart(draft) : Promise.resolve({ ok: true });
      },
      consentCancel: options?.consentCancel ?? (async () => undefined),
      ...(options?.openMacAudioSettings ? { openMacAudioSettings: options.openMacAudioSettings } : {}),
      onConsentState: (cb: (s: unknown) => void) => {
        onConsentStateCalls += 1;
        stateSubscribers.add(cb);
        return () => {
          unsubCalls += 1;
          stateSubscribers.delete(cb);
        };
      },
    },
    addEventListener: (type: string, cb: FakeListener) => {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set<FakeListener>();
        winListeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener: (type: string, cb: FakeListener) => {
      winListeners.get(type)?.delete(cb);
    },
  };

  const dispatchWindow = (type: string, extra?: Partial<FakeEvent>) => {
    let prevented = false;
    for (const cb of Array.from(winListeners.get(type) ?? [])) {
      cb({
        preventDefault() {
          prevented = true;
        },
        ...extra,
      });
    }
    return prevented;
  };

  const totalDomListeners = () => {
    let total = 0;
    for (const el of byId.values()) total += el.listenerCount();
    return total;
  };

  const totalWindowListeners = () => {
    let total = 0;
    for (const set of winListeners.values()) total += set.size;
    return total;
  };

  return {
    byId,
    docMock,
    defaultState,
    startDrafts,
    pushRawState: (state: unknown) => {
      for (const cb of Array.from(stateSubscribers)) cb(state);
    },
    dispatchWindow,
    totalDomListeners,
    totalWindowListeners,
    unsubCalls: () => unsubCalls,
    onConsentStateCalls: () => onConsentStateCalls,
    initCalls: () => initCalls,
    activeSubscriberCount: () => stateSubscribers.size,
    cleanup: () => {
      g.window = prevWindow;
      g.document = prevDocument;
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe('consent-ui hardening (#10527)', () => {
  it('fails closed on readiness and submit while current === null or after consentInit rejects', async () => {
    let rejectInit: ((err: Error) => void) | null = null;
    const harness = makeHarness({
      consentInit: () =>
        new Promise((_resolve, reject) => {
          rejectInit = reject;
        }),
    });

    let dispose: () => void = () => undefined;
    try {
      dispose = bootConsentUi();
      const submitBtn = harness.byId.get('submit-btn')!;
      const copyBtn = harness.byId.get('copy-notice')!;
      const titleInput = harness.byId.get('title-input')!;
      const form = harness.byId.get('consent-form')!;
      const errorBox = harness.byId.get('error-box')!;

      // Before consentInit resolves: Start and Copy are disabled, typing title does not unlock Start, and submit refuses IPC.
      expect(submitBtn.disabled).toBe(true);
      expect(copyBtn.disabled).toBe(true);
      titleInput.value = 'Cuộc họp quan trọng';
      titleInput.dispatch('input');
      expect(submitBtn.disabled).toBe(true);
      expect(form.dispatch('submit')).toBe(true);
      expect(harness.startDrafts).toHaveLength(0);

      // After consentInit rejects: stays fail-closed and refuses submit.
      rejectInit!(new Error('IPC down'));
      await flushMicrotasks();
      expect(errorBox.classList.contains('hidden')).toBe(false);
      expect(submitBtn.disabled).toBe(true);
      expect(form.dispatch('submit')).toBe(true);
      expect(harness.startDrafts).toHaveLength(0);

      // Once strict state arrives, strict written-consent rules still apply (never bypassed).
      harness.pushRawState(makeDefaultState({ strictConsentPolicy: true }));
      expect(submitBtn.disabled).toBe(true);
      expect(form.dispatch('submit')).toBe(true);
      expect(harness.startDrafts).toHaveLength(0);
    } finally {
      dispose();
      harness.cleanup();
    }
  });

  it('returns an idempotent disposer, tears down prior instance on double-boot, auto-disposes on pagehide/beforeunload, and ignores late async callbacks', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    let resolveInit: ((state: ConsentViewState) => void) | null = null;
    let resolveCopy: (() => void) | null = null;
    let resolveStart: ((res: { ok: boolean; error?: string }) => void) | null = null;
    let resolveMac: (() => void) | null = null;
    let resolveCancel: (() => void) | null = null;
    let resolveRefreshWins: ((wins: ConsentViewState['windows']) => void) | null = null;

    const harness = makeHarness({
      consentInit: () =>
        new Promise((resolve) => {
          resolveInit = resolve;
        }),
      consentCopyNotice: () =>
        new Promise((resolve) => {
          resolveCopy = resolve;
        }),
      consentStart: () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
      openMacAudioSettings: () =>
        new Promise((resolve) => {
          resolveMac = resolve;
        }),
      consentCancel: () =>
        new Promise((resolve) => {
          resolveCancel = resolve;
        }),
      consentRefreshWindows: () =>
        new Promise((resolve) => {
          resolveRefreshWins = resolve;
        }),
    });

    try {
      // 1. Manual idempotent dispose detaches all listeners and unsubscribes once.
      const dispose1 = bootConsentUi();
      expect(harness.totalDomListeners()).toBeGreaterThan(0);
      expect(harness.totalWindowListeners()).toBe(3); // keydown, pagehide, beforeunload
      expect(harness.activeSubscriberCount()).toBe(1);

      dispose1();
      dispose1(); // idempotent
      expect(harness.totalDomListeners()).toBe(0);
      expect(harness.totalWindowListeners()).toBe(0);
      expect(harness.unsubCalls()).toBe(1);
      expect(harness.activeSubscriberCount()).toBe(0);

      // Late consentInit resolution after dispose1 must NOT render into DOM.
      resolveInit!(makeDefaultState());
      await flushMicrotasks();
      expect(harness.byId.get('window-select')!.options).toHaveLength(0);

      // 2. Double-boot automatically disposes the previous active instance before attaching the new one.
      const dispose2 = bootConsentUi();
      const domCountAfterFirst = harness.totalDomListeners();
      const dispose3 = bootConsentUi();
      expect(harness.unsubCalls()).toBe(2);
      expect(harness.activeSubscriberCount()).toBe(1);
      expect(harness.totalDomListeners()).toBe(domCountAfterFirst);

      // Deliver state and start pending async calls, then trigger pagehide auto-dispose.
      harness.pushRawState(makeDefaultState({ macAudioSettingsAvailable: true }));
      const titleInput = harness.byId.get('title-input')!;
      const copyBtn = harness.byId.get('copy-notice')!;
      const copyStatus = harness.byId.get('copy-status')!;
      const macBtn = harness.byId.get('mac-settings-btn')!;
      const refreshBtn = harness.byId.get('refresh-btn')!;
      const form = harness.byId.get('consent-form')!;
      const errorBox = harness.byId.get('error-box')!;

      titleInput.value = 'Họp sắp đóng cửa sổ';
      copyBtn.dispatch('click');
      macBtn.dispatch('click');
      refreshBtn.dispatch('click');
      form.dispatch('submit');
      expect(harness.startDrafts).toHaveLength(1);

      // Auto-dispose via pagehide.
      harness.dispatchWindow('pagehide');
      expect(harness.totalDomListeners()).toBe(0);
      expect(harness.totalWindowListeners()).toBe(0);
      expect(harness.unsubCalls()).toBe(3);

      // Resolve all in-flight promises after pagehide: zero DOM updates, zero unhandled rejections.
      resolveCopy!();
      resolveMac!();
      resolveRefreshWins!([{ hwnd: '9', pid: 909, client: 'slack', appName: 'Slack', title: 'Late' }]);
      resolveStart!({ ok: false, error: 'LATE_ERROR' });
      await flushMicrotasks();

      expect(copyStatus.textContent).toBe('');
      expect(errorBox.textContent).toBe('');
      expect(macBtn.disabled).toBe(true); // untouched after dispose
      expect(unhandled).toHaveLength(0);

      // Calling old disposers is a safe no-op.
      dispose2();
      dispose3();
      expect(harness.unsubCalls()).toBe(3);

      // 3. Auto-dispose via beforeunload also detaches everything and ignores late cancel.
      bootConsentUi();
      harness.pushRawState(makeDefaultState());
      harness.byId.get('cancel-btn')!.dispatch('click');
      harness.dispatchWindow('beforeunload');
      expect(harness.totalDomListeners()).toBe(0);
      expect(harness.totalWindowListeners()).toBe(0);
      expect(harness.unsubCalls()).toBe(4);
      resolveCancel!();
      await flushMicrotasks();
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      harness.cleanup();
    }
  });

  it('guards missing required DOM nodes on boot and safely rejects malformed ConsentView payloads', async () => {
    // 1. Missing required DOM node returns no-op disposer without throwing or subscribing.
    for (const missingId of ['consent-form', 'window-select', 'notice-text', 'submit-btn', 'error-box']) {
      const partial = makeHarness({ omitIds: [missingId] });
      try {
        let disposer: (() => void) | null = null;
        expect(() => {
          disposer = bootConsentUi();
        }).not.toThrow();
        expect(typeof disposer).toBe('function');
        expect(partial.onConsentStateCalls()).toBe(0);
        expect(partial.initCalls()).toBe(0);
        expect(() => disposer?.()).not.toThrow();
      } finally {
        partial.cleanup();
      }
    }

    // 2. Malformed ConsentView payloads from consentInit and onConsentState do not throw and keep fail-closed state.
    const harness = makeHarness({
      consentInit: async () => ({ windows: 'not-an-array', noticeText: null }),
    });
    let dispose: () => void = () => undefined;
    try {
      dispose = bootConsentUi();
      await flushMicrotasks();

      const submitBtn = harness.byId.get('submit-btn')!;
      const errorBox = harness.byId.get('error-box')!;
      expect(submitBtn.disabled).toBe(true);
      expect(errorBox.classList.contains('hidden')).toBe(false);

      // Malformed pushes before valid state never throw and stay fail-closed.
      for (const bad of [
        null,
        undefined,
        'corrupt',
        [],
        { windows: [], noticeText: null },
        { windows: [], noticeText: { vi: 123, en: 'ok' } },
        { windows: 'bad', noticeText: { vi: 'a', en: 'b' } },
      ]) {
        expect(() => harness.pushRawState(bad)).not.toThrow();
      }
      expect(submitBtn.disabled).toBe(true);

      // Valid state loads normally; subsequent malformed push does not clobber valid state.
      harness.pushRawState(makeDefaultState());
      expect(harness.byId.get('window-select')!.options.map((o) => o.value)).toEqual(['pid:101', 'mic-only']);
      expect(() => harness.pushRawState({ windows: null, noticeText: null })).not.toThrow();
      expect(harness.byId.get('window-select')!.options.map((o) => o.value)).toEqual(['pid:101', 'mic-only']);
    } finally {
      dispose();
      harness.cleanup();
    }
  });

  it('strictly validates targetPid as a positive integer across renderState, selectedOfferedWindow, and submit', async () => {
    const harness = makeHarness({
      consentInit: async () =>
        makeDefaultState({
          windows: [
            { hwnd: '0', pid: 0, client: 'zoom', appName: 'Zero', title: 'Zero PID' },
            { hwnd: 'neg', pid: -1, client: 'zoom', appName: 'Neg', title: 'Negative PID' },
            { hwnd: 'flt', pid: 1.5, client: 'zoom', appName: 'Float', title: 'Float PID' },
            { hwnd: 'nan', pid: Number.NaN, client: 'zoom', appName: 'NaN', title: 'NaN PID' },
            { hwnd: 'ok', pid: 101, client: 'zoom', appName: 'Zoom', title: 'Họp sản phẩm - Zoom' },
          ],
        }),
    });

    let dispose: () => void = () => undefined;
    try {
      dispose = bootConsentUi();
      await flushMicrotasks();

      const windowSelect = harness.byId.get('window-select')!;
      const fillWrap = harness.byId.get('window-title-fill-wrap')!;
      const titleInput = harness.byId.get('title-input')!;
      const form = harness.byId.get('consent-form')!;

      // renderState filters out pid <= 0, float, NaN.
      expect(windowSelect.options.map((o) => o.value)).toEqual(['pid:101', 'mic-only']);
      expect(windowSelect.value).toBe('pid:101');
      expect(fillWrap.classList.contains('hidden')).toBe(false);

      // Invalid pid strings on windowSelect must hide offered window fill and omit targetPid on submit.
      for (const badChoice of ['pid:', 'pid:0', 'pid:-1', 'pid:1.5', 'pid:01', 'pid:abc', 'pid: 101']) {
        windowSelect.value = badChoice;
        windowSelect.dispatch('change');
        expect(fillWrap.classList.contains('hidden')).toBe(true);

        titleInput.value = `Test ${badChoice}`;
        form.dispatch('submit');
        await flushMicrotasks();
      }
      expect(harness.startDrafts).toHaveLength(7);
      for (const draft of harness.startDrafts) {
        expect('targetPid' in draft).toBe(false);
      }

      // Valid positive integer pid:101 includes targetPid: 101.
      windowSelect.value = 'pid:101';
      windowSelect.dispatch('change');
      expect(fillWrap.classList.contains('hidden')).toBe(false);
      titleInput.value = 'Cuộc họp hợp lệ';
      form.dispatch('submit');
      await flushMicrotasks();
      expect(harness.startDrafts).toHaveLength(8);
      expect(harness.startDrafts[7]?.targetPid).toBe(101);
    } finally {
      dispose();
      harness.cleanup();
    }
  });

  it('resets cross-session suggestion, preselect, auto-title, copyStatus, and summaryTemplateUserChanged on clearEventSelection', async () => {
    const harness = makeHarness({
      consentInit: async () =>
        makeDefaultState({
          preselectedEventId: 'ev-1',
          summaryTemplate: 'general',
        }),
    });

    let dispose: () => void = () => undefined;
    try {
      dispose = bootConsentUi();
      await flushMicrotasks();

      const titleInput = harness.byId.get('title-input')!;
      const agendaSelect = harness.byId.get('agenda-select')!;
      const suggestBox = harness.byId.get('suggest-box')!;
      const copyBtn = harness.byId.get('copy-notice')!;
      const copyStatus = harness.byId.get('copy-status')!;
      const templateSelect = harness.byId.get('summary-template-select')!;

      // Session 1: preselectedEventId applied & auto-filled title, copyStatus populated, user changed template.
      expect(agendaSelect.value).toBe('0');
      expect(titleInput.value).toBe('Họp giao ban tuần');
      expect(suggestBox.classList.contains('hidden')).toBe(true);

      copyBtn.dispatch('click');
      await flushMicrotasks();
      expect(copyStatus.textContent).not.toBe('');

      templateSelect.value = 'supplier';
      templateSelect.dispatch('change');
      expect(templateSelect.value).toBe('supplier');

      // New session push with clearEventSelection: true resets all cross-session UI state.
      harness.pushRawState(
        makeDefaultState({
          clearEventSelection: true,
          preselectedEventId: null,
          suggestedEventId: 'ev-1',
          summaryTemplate: 'briefing',
        }),
      );

      expect(agendaSelect.value).toBe('');
      expect(suggestBox.classList.contains('hidden')).toBe(false); // answeredSuggestions cleared
      expect(copyStatus.textContent).toBe('');
      expect(copyStatus.classList.contains('is-error')).toBe(false);
      expect(templateSelect.value).toBe('briefing'); // summaryTemplateUserChanged cleared

      // Re-pushing the same preselectedEventId works again (appliedPreselectId cleared),
      // while existing title is NOT overwritten because lastAutoFilledTitle was cleared.
      harness.pushRawState(
        makeDefaultState({
          clearEventSelection: false,
          preselectedEventId: 'ev-1',
          suggestedEventId: null,
          agendaEvents: [
            {
              id: 'ev-1',
              title: 'Tên mới từ lịch',
              startsAt: '2026-12-18T10:00:00.000Z',
              endsAt: '2026-12-18T10:30:00.000Z',
              joinHost: null,
            },
          ],
        }),
      );
      expect(agendaSelect.value).toBe('0');
      expect(titleInput.value).toBe('Họp giao ban tuần'); // preserved because lastAutoFilledTitle was cleared
    } finally {
      dispose();
      harness.cleanup();
    }
  });

  it('guards cancelConsent, macSettingsBtn finally, copyBtn aria-busy/re-entrancy, and sync-throwing consentStart', async () => {
    let cancelCalls = 0;
    let copyCalls = 0;
    const pendingCancels: Array<() => void> = [];
    const pendingMacs: Array<() => void> = [];
    const pendingCopies: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
    let startShouldSyncThrow = true;

    const harness = makeHarness({
      consentCancel: () => {
        cancelCalls += 1;
        return new Promise<void>((resolve) => {
          pendingCancels.push(resolve);
        });
      },
      consentCopyNotice: () => {
        copyCalls += 1;
        return new Promise<void>((resolve, reject) => {
          pendingCopies.push({ resolve, reject });
        });
      },
      openMacAudioSettings: () =>
        new Promise<void>((resolve) => {
          pendingMacs.push(resolve);
        }),
      consentStart: () => {
        if (startShouldSyncThrow) {
          throw new Error('sync bridge failure');
        }
        return Promise.resolve({ ok: true });
      },
    });

    let dispose: () => void = () => undefined;
    try {
      dispose = bootConsentUi();
      await flushMicrotasks();
      harness.pushRawState(makeDefaultState({ macAudioSettingsAvailable: true }));

      const cancelBtn = harness.byId.get('cancel-btn')!;
      const submitBtn = harness.byId.get('submit-btn')!;
      const macBtn = harness.byId.get('mac-settings-btn')!;
      const copyBtn = harness.byId.get('copy-notice')!;
      const copyStatus = harness.byId.get('copy-status')!;
      const langToggle = harness.byId.get('lang-toggle')!;
      const titleInput = harness.byId.get('title-input')!;
      const form = harness.byId.get('consent-form')!;
      const errorBox = harness.byId.get('error-box')!;

      // 1. Rapid cancel clicks + Escape while consentCancel is pending deduplicate to 1 IPC call; copyBtn is also blocked while cancelling.
      cancelBtn.dispatch('click');
      cancelBtn.dispatch('click');
      copyBtn.dispatch('click');
      expect(harness.dispatchWindow('keydown', { key: 'Escape', isComposing: false, keyCode: 27 })).toBe(false);
      expect(cancelCalls).toBe(1);
      expect(copyCalls).toBe(0);
      expect(cancelBtn.disabled).toBe(true);
      expect(submitBtn.disabled).toBe(true);
      expect(copyBtn.disabled).toBe(true);

      // Resolving consentCancel unlocks cancelBtn and copyBtn again.
      pendingCancels[0]!();
      await flushMicrotasks();
      expect(cancelBtn.disabled).toBe(false);
      expect(copyBtn.disabled).toBe(false);

      // 2. copyBtn synchronous single-flight lock + aria-busy + copySeq fencing via langToggle.
      copyBtn.dispatch('click');
      expect(copyCalls).toBe(1);
      expect(copyBtn.getAttribute('aria-busy')).toBe('true');

      // Re-entrant click while copying is rejected synchronously without firing a second IPC call.
      copyBtn.dispatch('click');
      expect(copyCalls).toBe(1);
      expect(copyBtn.getAttribute('aria-busy')).toBe('true');

      // Active copy #1 resolves -> updates status and clears aria-busy.
      pendingCopies[0]!.resolve();
      await flushMicrotasks();
      expect(copyBtn.getAttribute('aria-busy')).toBeNull();
      expect(copyStatus.textContent).toContain('Đã sao chép thông báo');

      // Switching language while copy #2 is in-flight clears aria-busy, unlocks retry #3, and fences stale copy #2.
      copyBtn.dispatch('click');
      expect(copyCalls).toBe(2);
      expect(copyBtn.getAttribute('aria-busy')).toBe('true');
      langToggle.dispatch('click');
      expect(copyBtn.getAttribute('aria-busy')).toBeNull();
      expect(copyStatus.textContent).toBe('');

      copyBtn.dispatch('click');
      expect(copyCalls).toBe(3);
      expect(copyBtn.getAttribute('aria-busy')).toBe('true');

      // Stale copy #2 settles -> must NOT clear aria-busy or write status while copy #3 is still in-flight.
      pendingCopies[1]!.reject(new Error('stale copy'));
      await flushMicrotasks();
      expect(copyBtn.getAttribute('aria-busy')).toBe('true');
      expect(copyStatus.textContent).toBe('');

      // Active copy #3 resolves cleanly.
      pendingCopies[2]!.resolve();
      await flushMicrotasks();
      expect(copyBtn.getAttribute('aria-busy')).toBeNull();
      expect(copyStatus.textContent).toContain('Đã sao chép thông báo');

      // Copy is blocked while current.busy === true.
      harness.pushRawState(makeDefaultState({ busy: true, macAudioSettingsAvailable: true }));
      expect(copyBtn.disabled).toBe(true);
      copyBtn.dispatch('click');
      expect(copyCalls).toBe(3);
      harness.pushRawState(makeDefaultState({ busy: false, macAudioSettingsAvailable: true }));

      // 3. macSettingsBtn finally guard: stale call #1 settling after cancel + call #2 must NOT unlock call #2.
      macBtn.dispatch('click');
      expect(pendingMacs).toHaveLength(1);
      expect(macBtn.disabled).toBe(true);
      expect(macBtn.getAttribute('aria-busy')).toBe('true');

      // Cancel resets macSettingsSeq & macBtn state; resolve cancel so cancel lock clears.
      cancelBtn.dispatch('click');
      expect(macBtn.disabled).toBe(false);
      expect(macBtn.getAttribute('aria-busy')).toBeNull();
      pendingCancels[1]!();
      await flushMicrotasks();

      // Start call #2 while call #1 is still pending.
      macBtn.dispatch('click');
      expect(pendingMacs).toHaveLength(2);
      expect(macBtn.disabled).toBe(true);
      expect(macBtn.getAttribute('aria-busy')).toBe('true');

      // Stale call #1 resolves -> finally guard ignores it; call #2 stays locked.
      pendingMacs[0]!();
      await flushMicrotasks();
      expect(macBtn.disabled).toBe(true);
      expect(macBtn.getAttribute('aria-busy')).toBe('true');

      // Active call #2 resolves -> unlocks cleanly.
      pendingMacs[1]!();
      await flushMicrotasks();
      expect(macBtn.disabled).toBe(false);
      expect(macBtn.getAttribute('aria-busy')).toBeNull();

      // 4. Sync throw inside bridge.consentStart is caught cleanly via callBridgePromise and releases submitting lock.
      titleInput.value = 'Cuộc họp kiểm thử lỗi đồng bộ';
      expect(() => form.dispatch('submit')).not.toThrow();
      await flushMicrotasks();
      expect(errorBox.classList.contains('hidden')).toBe(false);
      expect(errorBox.textContent).toContain('Không thể bắt đầu ghi cuộc họp');
      expect(submitBtn.disabled).toBe(false);

      startShouldSyncThrow = false;
      form.dispatch('submit');
      await flushMicrotasks();
      expect(harness.startDrafts).toHaveLength(2);
    } finally {
      dispose();
      harness.cleanup();
    }
  });

  it('uses replaceChildren instead of innerHTML and strips bidi overrides, control chars, and lone surrogates in cleanSingleLine', async () => {
    // 1. Source-level invariants: zero innerHTML, zero runtime imports, zero navigator.clipboard, zero em dashes.
    const consentUiSrc = readFileSync(fileURLToPath(new URL('../src/capture/ui/consent-ui.ts', import.meta.url)), 'utf8');
    const stripped = stripTypeScriptTypes(consentUiSrc, { mode: 'strip' });
    expect(consentUiSrc).not.toContain('innerHTML');
    expect(consentUiSrc).not.toContain('navigator.clipboard');
    expect(consentUiSrc).not.toContain('\u2014');
    expect(stripped).not.toMatch(/\bimport\s+[^'"]*['"]\.\.?\//);

    // 2. DOM clearing uses replaceChildren() without touching innerHTML.
    const harness = makeHarness();
    let dispose: () => void = () => undefined;
    try {
      dispose = bootConsentUi();
      await flushMicrotasks();

      const windowSelect = harness.byId.get('window-select')!;
      const agendaSelect = harness.byId.get('agenda-select')!;
      expect(windowSelect.replaceChildrenCalls()).toBeGreaterThanOrEqual(1);
      expect(agendaSelect.replaceChildrenCalls()).toBeGreaterThanOrEqual(1);
      expect(windowSelect.innerHtmlWrites()).toBe(0);
      expect(agendaSelect.innerHtmlWrites()).toBe(0);
    } finally {
      dispose();
      harness.cleanup();
    }

    // 3. cleanSingleLine strips bidi overrides/isolates, control characters, and unpaired UTF-16 surrogates while keeping valid emoji.
    expect(cleanSingleLine('A\u061C\u200E\u200F\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069B')).toBe('AB');
    expect(cleanSingleLine('Dự án\n\tAlpha\u0000\u0007\u001F\u007F\u009F')).toBe('Dự án Alpha');
    const cleanedLone = cleanSingleLine('Họp \uD83D tuần \uDC00 48');
    expect(cleanedLone).toBe('Họp tuần 48');
    expect(cleanedLone.isWellFormed()).toBe(true);
    expect(cleanSingleLine('Họp 🚀 quý 1')).toBe('Họp 🚀 quý 1');
    expect(cleanSingleLine('Họp \uD83D\uD83D\uDE80 ok')).toBe('Họp 🚀 ok');
    expect(cleanSingleLine(null)).toBe('');
    expect(cleanSingleLine(undefined)).toBe('');

    expect(
      formatConsentOptionsSummary({
        summaryTemplate: 'general',
        language: 'vi',
        visibility: 'attendees',
        projectName: 'Dự \u202Eán\u202C \uD83D Alpha',
        partyName: 'Công\u2066 ty\u2069 Beta\u0007',
      }),
    ).toBe('Tóm tắt chung · Tiếng Việt · Người dự họp · Dự án Alpha · Công ty Beta');
  });

  it('scrubs invisible/format/tag chars, prevents surrogate smuggling, NFC-normalizes titles, and blocks invisible-only submit (#10757)', async () => {
    // 1. Complete Unicode/invisible/surrogate/NFC scrubbing in cleanSingleLine.
    expect(cleanSingleLine('\u200B\u200C\u200D\u2060\uFEFF\u00AD\u034F\u{E0001}\u{E0061}\u{E007F}')).toBe('');
    expect(cleanSingleLine('Họp\u00AD \u200Bquý\u034F \u20602\u{E007F}\uFEFF')).toBe('Họp quý 2');
    // Lone surrogates are stripped BEFORE removing invisible chars so split pairs cannot smuggle an astral emoji.
    expect(cleanSingleLine('Họp \uD83D\u200B\uDE80 tuần')).toBe('Họp tuần');
    expect(cleanSingleLine('Họp \uD83D\u202E\uDE80 tuần')).toBe('Họp tuần');
    // macOS NFD Vietnamese title normalizes to NFC.
    const nfdTitle = 'Họp sản phẩm'.normalize('NFD');
    expect(nfdTitle).not.toBe('Họp sản phẩm');
    expect(cleanSingleLine(nfdTitle)).toBe('Họp sản phẩm');

    // 2. consentStartBlocker rejects invisible-only and non-string titles.
    for (const emptyTitle of ['\u200B\u202E\uFEFF', '\u00AD\u034F\u200D\u2060\u{E0061}', '\uD83D\u200B\uDC00']) {
      expect(
        consentStartBlocker({
          title: emptyTitle,
          consentMethod: 'told_at_start',
          consentAgreed: true,
        }),
      ).toMatchObject({ kind: 'title' });
    }
    expect(
      consentStartBlocker({
        title: 123 as unknown as string,
        consentMethod: 'told_at_start',
        consentAgreed: true,
      }),
    ).toMatchObject({ kind: 'title' });

    // 3. DOM integration: invisible-only title blocks start & keeps fill chip; NFD title matches offered title; submitted payload is sanitized & NFC.
    const harness = makeHarness();
    let dispose: () => void = () => undefined;
    try {
      dispose = bootConsentUi();
      await flushMicrotasks();

      const titleInput = harness.byId.get('title-input')!;
      const submitBtn = harness.byId.get('submit-btn')!;
      const fillWrap = harness.byId.get('window-title-fill-wrap')!;
      const form = harness.byId.get('consent-form')!;
      const errorBox = harness.byId.get('error-box')!;

      titleInput.value = '\u200B\u202E\uFEFF\u00AD\u034F';
      titleInput.dispatch('input');
      expect(submitBtn.disabled).toBe(true);
      expect(fillWrap.classList.contains('hidden')).toBe(false);
      expect(form.dispatch('submit')).toBe(true);
      await flushMicrotasks();
      expect(harness.startDrafts).toHaveLength(0);
      expect(titleInput.getAttribute('aria-invalid')).toBe('true');
      expect(errorBox.classList.contains('hidden')).toBe(false);

      // macOS NFD title matching offered window title ("Họp sản phẩm") hides the duplicate fill chip.
      titleInput.value = nfdTitle;
      titleInput.dispatch('input');
      expect(submitBtn.disabled).toBe(false);
      expect(fillWrap.classList.contains('hidden')).toBe(true);

      // Submitting a title with NFD + invisible/bidi/smuggled-surrogate chars sends the scrubbed NFC title.
      titleInput.value = `  \u200B${nfdTitle}\u202E \uD83D\u200B\uDE80 quý 2\u{E0061}  `;
      titleInput.dispatch('input');
      form.dispatch('submit');
      await flushMicrotasks();
      expect(harness.startDrafts).toHaveLength(1);
      expect(harness.startDrafts[0]?.title).toBe('Họp sản phẩm quý 2');
    } finally {
      dispose();
      harness.cleanup();
    }
  });

  it('sanitizes and NFC-normalizes appName and caps cleanOfferedWindowTitle by code points without splitting surrogates (#10757)', () => {
    expect(
      cleanOfferedWindowTitle({
        appName: '\u202EZoom\u200B\uFEFF',
        title: 'Họp quý 2 - Zoom',
      }),
    ).toBe('Họp quý 2');

    const nfdApp = 'Ứng dụng họp'.normalize('NFD');
    expect(
      cleanOfferedWindowTitle({
        appName: nfdApp,
        title: 'Trao đổi khách hàng - Ứng dụng họp',
      }),
    ).toBe('Trao đổi khách hàng');
    expect(
      cleanOfferedWindowTitle({
        appName: `${nfdApp}\u200B`,
        title: 'Ứng dụng họp',
      }),
    ).toBeNull();

    // Astral pairs crossing the old 200*2 UTF-16 slice boundary stay well-formed with exact 200 code points.
    const oddPrefixAstral = `A${'🚀'.repeat(205)}`;
    const cappedOdd = cleanOfferedWindowTitle({ appName: 'Slack', title: oddPrefixAstral });
    expect(cappedOdd).not.toBeNull();
    expect(cappedOdd!.isWellFormed()).toBe(true);
    expect(cappedOdd!).not.toContain('\uFFFD');
    expect(Array.from(cappedOdd!)).toHaveLength(200);
    expect(cappedOdd!.endsWith('🚀')).toBe(true);

    // Multi-MB input stays fast and truncates cleanly at 200 code points.
    const hugeTitle = `${'A'.repeat(199)}🚀${'B'.repeat(200_000)}`;
    const cappedHuge = cleanOfferedWindowTitle({ appName: 'Slack', title: hugeTitle });
    expect(cappedHuge).toBe(`${'A'.repeat(199)}🚀`);
    expect(cappedHuge!.isWellFormed()).toBe(true);
  });

  it('strictly validates Gregorian ISO dates, guards locale clock formatting, and validates formatMeetingStamp (#10757)', async () => {
    const validEnd = '2026-12-18T10:30:00.000Z';
    const refNow = Date.parse('2026-12-18T09:50:00.000Z');

    // Impossible Gregorian calendar dates and years < 100 are rejected.
    for (const badIso of [
      '2026-02-31T10:00:00Z',
      '2026-04-31T00:00:00Z',
      '2026-02-29T10:00:00Z',
      '2100-02-29T10:00:00Z',
      '0050-01-01T10:00:00Z',
      '0099-12-31T23:59:59Z',
      '2026-12-18T24:00:00Z',
      '2026-12-18T10:60:00Z',
      '2026-12-18T10:00:00+25:00',
      '2026-12-18T10:00:00',
      '2026-12-18',
    ]) {
      expect(formatConsentAgendaCountdown(badIso, validEnd, refNow)).toBeNull();
      expect(formatConsentClock(badIso)).toBe('');
    }

    // Non-string inputs do not throw.
    for (const nonStr of [null, undefined, 123, {}]) {
      expect(formatConsentAgendaCountdown(nonStr as unknown as string, validEnd, refNow)).toBeNull();
      expect(formatConsentClock(nonStr as unknown as string)).toBe('');
    }

    // Invalid endsAt does not produce a false in-progress countdown.
    expect(
      formatConsentAgendaCountdown(
        '2026-02-28T10:00:00Z',
        '2026-02-31T10:30:00Z',
        Date.parse('2026-02-28T10:05:00Z'),
      ),
    ).toBeNull();

    // Valid leap-year dates (divisible by 4 and 400) and timezone offsets succeed.
    expect(
      formatConsentAgendaCountdown(
        '2024-02-29T10:00:00Z',
        '2024-02-29T10:30:00Z',
        Date.parse('2024-02-29T09:50:00Z'),
      ),
    ).toEqual({ kind: 'upcoming', label: 'Còn 10 phút' });
    expect(
      formatConsentAgendaCountdown(
        '2000-02-29T10:00:00Z',
        '2000-02-29T10:30:00Z',
        Date.parse('2000-02-29T10:15:00Z'),
      ),
    ).toEqual({ kind: 'in-progress', label: 'Đang diễn ra' });
    expect(
      formatConsentAgendaCountdown(
        '2026-12-18T17:00:00+07:00',
        '2026-12-18T17:30:00+07:00',
        Date.parse('2026-12-18T09:50:00Z'),
      ),
    ).toEqual({ kind: 'upcoming', label: 'Còn 10 phút' });

    // formatConsentClock and DOM rendering fall back to HH:mm if toLocaleTimeString throws.
    const spy = vi.spyOn(Date.prototype, 'toLocaleTimeString').mockImplementation(() => {
      throw new RangeError('broken locale');
    });
    const harness = makeHarness({
      consentInit: async () =>
        makeDefaultState({
          agendaEvents: [
            {
              id: 'ev-ok',
              title: 'Họp hợp lệ',
              startsAt: '2026-12-18T10:00:00.000Z',
              endsAt: '2026-12-18T10:30:00.000Z',
              joinHost: 'meet.google.com',
            },
            {
              id: 'ev-bad',
              title: 'Họp ngày sai',
              startsAt: '2026-02-31T10:00:00Z',
              endsAt: '2026-02-31T10:30:00Z',
              joinHost: null,
            },
          ],
          suggestedEventId: 'ev-ok',
        }),
    });
    let dispose: () => void = () => undefined;
    try {
      expect(formatConsentClock('2026-12-18T10:00:00.000Z')).toMatch(/^\d{2}:\d{2}$/);
      dispose = bootConsentUi();
      await flushMicrotasks();
      expect(harness.byId.get('suggest-detail')!.textContent).toMatch(/\d{2}:\d{2} đến \d{2}:\d{2}/);
      const agendaOpts = harness.byId.get('agenda-select')!.options;
      expect(agendaOpts[2]?.textContent).toBe('Họp ngày sai');
    } finally {
      dispose();
      harness.cleanup();
      spy.mockRestore();
    }

    // formatMeetingStamp guards non-Date and invalid Date inputs without throwing.
    for (const badDate of [null, '2026-12-18', 12345, { getTime: () => 0 }, new Date('invalid')]) {
      const stamp = formatMeetingStamp(badDate as unknown as Date);
      expect(stamp).toMatch(/^\d{2}:\d{2} \d{2}\/\d{2}$/);
      expect(stamp).not.toContain('NaN');
    }
  });

  it('strictly validates HTTPS join URLs against control chars, whitespace, invisible/bidi chars, and max length (#10757)', async () => {
    expect(isValidHttpsJoinUrl('https://meet.google.com/abc-defg-hij')).toBe(true);
    expect(isValidHttpsJoinUrl('https://zoom.us/j/123456789?pwd=ok')).toBe(true);
    const exactMaxUrl = `https://meet.google.com/${'a'.repeat(2048 - 'https://meet.google.com/'.length)}`;
    expect(exactMaxUrl.length).toBe(2048);
    expect(isValidHttpsJoinUrl(exactMaxUrl)).toBe(true);

    for (const badUrl of [
      '',
      'http://meet.google.com/abc',
      'https://',
      'https://user:pass@meet.google.com/abc',
      'https://meet.google.com/a\tb',
      'https://meet.google.com/a\nb',
      'https://meet.google.com/a\rb',
      'https://meet.google.com/abc\n',
      '\thttps://meet.google.com/abc',
      'https://meet.google.com/a b',
      ' https://meet.google.com/abc ',
      'https://meet.google.com/\u0000abc',
      'https://meet.google.com/\u200Babc',
      'https://meet.google.com/\u202Eabc',
      'https://meet.google.com/\uFEFFabc',
      'https://meet.google.com/\u00ADabc',
      'https://meet.google.com/\u034Fabc',
      'https://meet.google.com/\u{E0061}abc',
      'https://meet.google.com/\uD83Dabc',
      `${exactMaxUrl}a`,
      null as unknown as string,
      123 as unknown as string,
    ]) {
      expect(isValidHttpsJoinUrl(badUrl)).toBe(false);
    }

    // consentStartBlocker and onFormSubmit reject join URLs with \t/\n/\r/\u200B/bidi or >2048 chars.
    for (const badJoinUrl of [
      'https://meet.google.com/a\tb',
      'https://meet.google.com/abc\n',
      '\rhttps://meet.google.com/abc',
      'https://meet.google.com/\u200Babc',
      'https://meet.google.com/\u202Eabc',
      `${exactMaxUrl}x`,
    ]) {
      expect(
        consentStartBlocker({
          title: 'Cuộc họp hợp lệ',
          joinUrl: badJoinUrl,
          consentMethod: 'told_at_start',
          consentAgreed: true,
        }),
      ).toMatchObject({ kind: 'joinUrl' });
    }

    const harness = makeHarness();
    let dispose: () => void = () => undefined;
    try {
      dispose = bootConsentUi();
      await flushMicrotasks();

      const titleInput = harness.byId.get('title-input')!;
      const joinUrlInput = harness.byId.get('join-url-input')!;
      const form = harness.byId.get('consent-form')!;

      titleInput.value = 'Họp kiểm tra link';
      joinUrlInput.value = 'https://meet.google.com/abc\u200Bdef';
      joinUrlInput.dispatch('input');
      expect(harness.byId.get('submit-btn')!.disabled).toBe(true);
      form.dispatch('submit');
      await flushMicrotasks();
      expect(harness.startDrafts).toHaveLength(0);
      expect(joinUrlInput.getAttribute('aria-invalid')).toBe('true');
    } finally {
      dispose();
      harness.cleanup();
    }
  });

  it('uses prototype-safe scrubbed notices, guards non-string documentLang, bounds option summaries, and sanitizes submit errors (#10757)', async () => {
    // 1. resolveQuickTitleLanguage guards non-string documentLang without throwing.
    for (const badLang of [123, {}, [], true, null, undefined]) {
      expect(resolveQuickTitleLanguage({ documentLang: badLang as unknown as string })).toBe('vi');
    }

    // 2. formatConsentOptionsSummary bounds oversized projectName and partyName safely without splitting surrogates.
    const longProject = `${'P'.repeat(79)}🚀${'x'.repeat(200)}`;
    const longParty = `${'C'.repeat(79)}🎯${'y'.repeat(200)}`;
    const summary = formatConsentOptionsSummary({
      summaryTemplate: 'general',
      language: 'vi',
      visibility: 'attendees',
      projectName: longProject,
      partyName: longParty,
    });
    const parts = summary.split(' · ');
    expect(parts).toHaveLength(5);
    expect(parts[3]).toBe(`${'P'.repeat(79)}🚀`);
    expect(parts[4]).toBe(`${'C'.repeat(79)}🎯`);
    expect(summary.isWellFormed()).toBe(true);

    // 3. renderNotice uses Object.hasOwn, scrubs control/bidi/invisible chars while preserving newlines, and onFormSubmit sanitizes/caps res.error.
    let nextStartResponse: { ok: boolean; error?: string } = {
      ok: false,
      error: `\u202E\u0007${'Lỗi '.normalize('NFD')}${'A'.repeat(395)}🚀${'Z'.repeat(500)}`,
    };
    const protoNotice = { vi: 'PROTOTYPE_VI', en: 'PROTOTYPE_EN' };
    const ownNotice = Object.create(protoNotice) as { vi: string; en?: string };
    ownNotice.vi = `Dòng 1\r\nDòng \u202E2\u200B\u0007\n${'Biên bản'.normalize('NFD')}\uD83D\u200B\uDE80`;
    ownNotice.en = 'Own EN line 1\nOwn EN line 2';

    const harness = makeHarness({
      consentInit: async () =>
        makeDefaultState({
          noticeText: ownNotice as { vi: string; en: string },
        }),
      consentStart: async () => nextStartResponse,
    });
    let dispose: () => void = () => undefined;
    try {
      dispose = bootConsentUi();
      await flushMicrotasks();

      const noticeEl = harness.byId.get('notice-text')!;
      const langToggle = harness.byId.get('lang-toggle')!;
      const titleInput = harness.byId.get('title-input')!;
      const form = harness.byId.get('consent-form')!;
      const errorBox = harness.byId.get('error-box')!;

      // Notice text is scrubbed + NFC-normalized while preserving newlines.
      expect(noticeEl.textContent).toBe('Dòng 1\nDòng 2\nBiên bản');
      expect(noticeEl.textContent.isWellFormed()).toBe(true);

      // Inherited prototype noticeText keys are rejected on push and never read by renderNotice even if an own key is deleted.
      const inheritedOnly = Object.create(protoNotice) as { vi: string; en: string };
      harness.pushRawState(makeDefaultState({ noticeText: inheritedOnly }));
      expect(noticeEl.textContent).toBe('Dòng 1\nDòng 2\nBiên bản');

      // Default VI and EN recording notices render verbatim without truncation.
      harness.pushRawState(makeDefaultState());
      expect(noticeEl.textContent).toBe(RECORDING_NOTICE.text.vi);
      langToggle.dispatch('click');
      expect(noticeEl.textContent).toBe(RECORDING_NOTICE.text.en);
      langToggle.dispatch('click');
      expect(noticeEl.textContent).toBe(RECORDING_NOTICE.text.vi);

      // Re-push ownNotice, then delete own `en` key to prove renderNotice never falls through to prototype `en`.
      harness.pushRawState(makeDefaultState({ noticeText: ownNotice as { vi: string; en: string } }));
      delete ownNotice.en;
      langToggle.dispatch('click');
      expect(noticeEl.textContent).toBe('');
      expect(noticeEl.textContent).not.toContain('PROTOTYPE_EN');

      // onFormSubmit scrubs bidi/control/NFD and caps res.error safely without splitting surrogates.
      titleInput.value = 'Cuộc họp kiểm thử lỗi';
      form.dispatch('submit');
      await flushMicrotasks();
      expect(errorBox.classList.contains('hidden')).toBe(false);
      expect(errorBox.textContent).toBe(`Lỗi ${'A'.repeat(395)}🚀`);
      expect(errorBox.textContent.isWellFormed()).toBe(true);
      expect(Array.from(errorBox.textContent)).toHaveLength(400);

      // Invisible-only res.error falls back to default message.
      nextStartResponse = { ok: false, error: '\u200B\u202E\u0007\uFEFF' };
      form.dispatch('submit');
      await flushMicrotasks();
      expect(errorBox.textContent).toBe('Không thể bắt đầu ghi cuộc họp.');
    } finally {
      dispose();
      harness.cleanup();
    }
  });

  it('aligns Unicode/NFC invisible-char parity with consent.ts and caps labels on grapheme boundaries (#11477)', () => {
    // 1. Braille Pattern Blank (\u2800), Interlinear Annotations (\uFFF9-\uFFFB), and Mongolian FVS (\u180B-\u180D) are stripped.
    for (const invisibleOnly of ['\u2800', '\uFFF9\uFFFA\uFFFB', '\u180B\u180C\u180D', '\u2800\u200B\uFFF9']) {
      expect(cleanSingleLine(invisibleOnly)).toBe('');
      expect(
        consentStartBlocker({
          title: invisibleOnly,
          consentMethod: 'told_at_start',
          consentAgreed: true,
        }),
      ).toMatchObject({ kind: 'title' });
    }
    expect(cleanSingleLine('Họp\u2800 tuần\uFFF9 50\u180B')).toBe('Họp tuần 50');

    // Join URLs reject \u2800, \uFFF9-\uFFFB, and \u180B-\u180D.
    for (const badUrl of [
      'https://meet.google.com/\u2800abc',
      'https://meet.google.com/\uFFF9abc',
      'https://meet.google.com/\uFFFBabc',
      'https://meet.google.com/\u180Babc',
    ]) {
      expect(isValidHttpsJoinUrl(badUrl)).toBe(false);
    }

    // 2. NFC normalization occurs before whitespace trimming and capping.
    const nfdSpaced = `  ${'Tiếng Việt'.normalize('NFD')}  `;
    expect(cleanSingleLine(nfdSpaced)).toBe('Tiếng Việt');

    // 3. Grapheme-safe capping never splits multi-code-point combining marks, flag emojis, skin-tone emojis, or keycaps.
    const combiningCluster = 'e\u0301\u0308'; // NFC: 'é\u0308' (2 code points, 1 grapheme)
    const cappedCombining = cleanSingleLine(`${'a'.repeat(9)}${combiningCluster}z`, 10);
    expect(cappedCombining).toBe('a'.repeat(9));
    expect(cleanSingleLine(`${'a'.repeat(8)}${combiningCluster}z`, 10)).toBe(`${'a'.repeat(8)}${combiningCluster.normalize('NFC')}`);

    const cappedFlag = cleanSingleLine(`${'a'.repeat(9)}🇻🇳z`, 10);
    expect(cappedFlag).toBe('a'.repeat(9));
    expect(cleanSingleLine(`${'a'.repeat(8)}🇻🇳z`, 10)).toBe(`${'a'.repeat(8)}🇻🇳`);

    const cappedSkinTone = cleanSingleLine(`${'a'.repeat(9)}👍🏽z`, 10);
    expect(cappedSkinTone).toBe('a'.repeat(9));

    const cappedKeycap = cleanSingleLine(`${'a'.repeat(8)}1\uFE0F\u20E3z`, 10);
    expect(cappedKeycap).toBe('a'.repeat(8));

    // Oversized combining-mark cluster (Zalgo DoS) cannot bypass maxChars.
    const zalgo = `ok ${'a'}${'\u0301'.repeat(300)}`;
    const cappedZalgo = cleanSingleLine(zalgo, 20);
    expect(cappedZalgo).toBe('ok');
    expect(Array.from(cappedZalgo).length).toBeLessThanOrEqual(20);
  });

  it('guards helpers and IPC payloads against null, prototype-inherited keys, and throwing getters (#11477)', async () => {
    // 1. Direct helper guards on null / non-object / inherited prototype / throwing getters.
    expect(consentStartBlocker(null as unknown as Parameters<typeof consentStartBlocker>[0])).toMatchObject({ kind: 'title' });
    expect(consentStartBlocker(undefined as unknown as Parameters<typeof consentStartBlocker>[0])).toMatchObject({ kind: 'title' });
    expect(consentStartBlocker('bad' as unknown as Parameters<typeof consentStartBlocker>[0])).toMatchObject({ kind: 'title' });

    const protoBlocker = Object.create({
      title: 'Inherited Title',
      consentMethod: 'in_call_chat',
      consentAgreed: true,
    }) as Parameters<typeof consentStartBlocker>[0];
    expect(consentStartBlocker(protoBlocker)).toMatchObject({ kind: 'title' });

    const protoStrictAgreed = Object.assign(Object.create({ consentAgreed: true, consentMethod: 'in_call_chat' }), {
      title: 'Họp riêng',
      strictConsentPolicy: true,
    }) as Parameters<typeof consentStartBlocker>[0];
    expect(consentStartBlocker(protoStrictAgreed)).toMatchObject({ kind: 'consentMethod' });

    const throwingTitleBlocker = {};
    Object.defineProperty(throwingTitleBlocker, 'title', {
      enumerable: true,
      get() {
        throw new Error('boom title');
      },
    });
    expect(consentStartBlocker(throwingTitleBlocker as Parameters<typeof consentStartBlocker>[0])).toMatchObject({
      kind: 'title',
    });

    const throwingStrictBlocker = { title: 'Họp chuẩn', consentMethod: 'told_at_start', consentAgreed: true };
    Object.defineProperty(throwingStrictBlocker, 'strictConsentPolicy', {
      enumerable: true,
      get() {
        throw new Error('boom strict');
      },
    });
    expect(consentStartBlocker(throwingStrictBlocker)).toMatchObject({ kind: 'consentMethod' });

    const throwingFallbackBlocker = { title: 'Họp chuẩn', consentMethod: 'told_at_start', consentAgreed: true };
    Object.defineProperty(throwingFallbackBlocker, 'systemFallbackRequired', {
      enumerable: true,
      get() {
        throw new Error('boom fallback');
      },
    });
    expect(consentStartBlocker(throwingFallbackBlocker)).toMatchObject({ kind: 'systemFallback' });

    // formatConsentOptionsSummary guards null, inherited keys, and throwing getters.
    expect(formatConsentOptionsSummary(null as unknown as Parameters<typeof formatConsentOptionsSummary>[0])).toBe(
      'Tóm tắt chung · Tiếng Việt · Người dự họp',
    );
    const protoSummary = Object.create({
      summaryTemplate: 'supplier',
      language: 'en',
      visibility: 'org',
      projectName: 'Inherited Project',
      partyName: 'Inherited Party',
    }) as Parameters<typeof formatConsentOptionsSummary>[0];
    expect(formatConsentOptionsSummary(protoSummary)).toBe('Tóm tắt chung · Tiếng Việt · Người dự họp');
    const throwingSummary = {};
    Object.defineProperty(throwingSummary, 'projectName', {
      enumerable: true,
      get() {
        throw new Error('boom project');
      },
    });
    expect(formatConsentOptionsSummary(throwingSummary as Parameters<typeof formatConsentOptionsSummary>[0])).toBe(
      'Tóm tắt chung · Tiếng Việt · Người dự họp',
    );

    // cleanOfferedWindowTitle guards prototype-inherited keys and throwing getters.
    const protoWin = Object.create({ appName: 'Zoom', title: 'Inherited Meeting - Zoom' });
    expect(cleanOfferedWindowTitle(protoWin)).toBeNull();
    const throwingWin = {};
    Object.defineProperty(throwingWin, 'title', {
      enumerable: true,
      get() {
        throw new Error('boom win title');
      },
    });
    expect(cleanOfferedWindowTitle(throwingWin as Parameters<typeof cleanOfferedWindowTitle>[0])).toBeNull();

    // 2. IPC payloads with throwing getters on individual window/agenda/link-target entries skip bad entries without crashing.
    const badWindow = { hwnd: 'bad', pid: 999, client: 'zoom', appName: 'Zoom' };
    Object.defineProperty(badWindow, 'title', {
      enumerable: true,
      get() {
        throw new Error('bad window title getter');
      },
    });
    const badAgenda = { id: 'ev-bad', startsAt: '', endsAt: '', joinHost: null };
    Object.defineProperty(badAgenda, 'title', {
      enumerable: true,
      get() {
        throw new Error('bad agenda getter');
      },
    });
    const badProject = { id: 'proj-bad' };
    Object.defineProperty(badProject, 'name', {
      enumerable: true,
      get() {
        throw new Error('bad project getter');
      },
    });

    const throwingConsentView = { noticeText: RECORDING_NOTICE.text };
    Object.defineProperty(throwingConsentView, 'windows', {
      enumerable: true,
      get() {
        throw new Error('boom windows');
      },
    });

    let startResponseMode: 'throwing-ok' | 'proto-ok' = 'throwing-ok';
    const harness = makeHarness({
      consentInit: async () =>
        makeDefaultState({
          windows: [
            badWindow as unknown as ConsentViewState['windows'][number],
            { hwnd: '1', pid: 101, client: 'zoom', appName: 'Zoom', title: 'Họp an toàn - Zoom' },
          ],
          agendaEnabled: true,
          agendaEvents: [
            badAgenda as unknown as ConsentViewState['agendaEvents'][number],
            {
              id: 'ev-good',
              title: 'Lịch hợp lệ',
              startsAt: '2026-12-18T10:00:00.000Z',
              endsAt: '2026-12-18T10:30:00.000Z',
              joinHost: null,
            },
          ],
          suggestedEventId: 'ev-good',
          linkTargets: {
            projects: [
              badProject as unknown as NonNullable<ConsentViewState['linkTargets']>['projects'][number],
              { id: 'proj-good', name: 'Dự án An Toàn' },
            ],
            parties: [],
          },
        }),
      consentStart: async () => {
        if (startResponseMode === 'throwing-ok') {
          const hostile = {};
          Object.defineProperty(hostile, 'ok', {
            enumerable: true,
            get() {
              throw new Error('boom ok');
            },
          });
          return hostile as { ok: boolean };
        }
        return Object.create({ ok: true }) as { ok: boolean };
      },
    });

    let dispose: () => void = () => undefined;
    try {
      dispose = bootConsentUi();
      await flushMicrotasks();

      const windowSelect = harness.byId.get('window-select')!;
      const agendaSelect = harness.byId.get('agenda-select')!;
      const projectSelect = harness.byId.get('project-select')!;
      const titleInput = harness.byId.get('title-input')!;
      const form = harness.byId.get('consent-form')!;
      const errorBox = harness.byId.get('error-box')!;

      // Good entries survived while throwing entries were skipped.
      expect(windowSelect.options.map((o) => o.value)).toEqual(['pid:101', 'mic-only']);
      expect(agendaSelect.options.map((o) => o.dataset.agendaId)).toEqual([undefined, 'ev-good']);
      expect(projectSelect.options.map((o) => o.value)).toEqual(['', 'proj-good']);

      // Pushing a ConsentView whose windows getter throws is safely rejected without clobbering UI.
      expect(() => harness.pushRawState(throwingConsentView)).not.toThrow();
      expect(windowSelect.options.map((o) => o.value)).toEqual(['pid:101', 'mic-only']);

      // onFormSubmit handles throwing `res.ok` getter and prototype-inherited `ok: true` safely (never wipes titleInput).
      titleInput.value = 'Cuộc họp kiểm tra IPC';
      form.dispatch('submit');
      await flushMicrotasks();
      expect(titleInput.value).toBe('Cuộc họp kiểm tra IPC');
      expect(errorBox.classList.contains('hidden')).toBe(false);

      startResponseMode = 'proto-ok';
      form.dispatch('submit');
      await flushMicrotasks();
      expect(titleInput.value).toBe('Cuộc họp kiểm tra IPC');
      expect(errorBox.classList.contains('hidden')).toBe(false);
    } finally {
      dispose();
      harness.cleanup();
    }
  });

  it('guards modifier/defaultPrevented Escape, rescues focus when hiding active sections, bounds countdowns, and sanitizes DOM fallback link target names (#11477)', async () => {
    // 1. Countdown bounds: <= 7 days produces label, > 7 days returns null.
    const baseNow = Date.parse('2026-12-22T00:00:00.000Z');
    const exactSevenDays = new Date(baseNow + 7 * 24 * 60 * 60_000).toISOString();
    const overSevenDays = new Date(baseNow + 7 * 24 * 60 * 60_000 + 1).toISOString();
    const distantEnd = new Date(baseNow + 8 * 24 * 60 * 60_000).toISOString();
    expect(formatConsentAgendaCountdown(exactSevenDays, distantEnd, baseNow)).toEqual({
      kind: 'upcoming',
      label: 'Còn 168 giờ',
    });
    expect(formatConsentAgendaCountdown(overSevenDays, distantEnd, baseNow)).toBeNull();

    // 2. DOM integration: Escape guards, focus rescue on hide, refresh synchronous lock, and DOM fallback sanitization.
    let cancelCalls = 0;
    let refreshCalls = 0;
    let resolveRefresh: ((wins: ConsentViewState['windows']) => void) | null = null;
    const harness = makeHarness({
      consentInit: async () =>
        makeDefaultState({
          systemFallbackRequired: true,
          macAudioSettingsAvailable: true,
          error: 'Cần xác nhận ghi âm',
        }),
      consentCancel: async () => {
        cancelCalls += 1;
      },
      consentRefreshWindows: () => {
        refreshCalls += 1;
        return new Promise((resolve) => {
          resolveRefresh = resolve;
        });
      },
    });

    let dispose: () => void = () => undefined;
    try {
      dispose = bootConsentUi();
      await flushMicrotasks();

      const titleInput = harness.byId.get('title-input')!;
      const heading = harness.byId.get('heading')!;
      const fillWrap = harness.byId.get('window-title-fill-wrap')!;
      const fillBtn = harness.byId.get('window-title-fill')!;
      const suggestBox = harness.byId.get('suggest-box')!;
      const suggestYes = harness.byId.get('suggest-yes')!;
      const fallbackBox = harness.byId.get('fallback-box')!;
      const fallbackConfirm = harness.byId.get('fallback-confirm')!;
      const macSettingsBtn = harness.byId.get('mac-settings-btn')!;
      const refreshBtn = harness.byId.get('refresh-btn')!;
      const projectSelect = harness.byId.get('project-select')!;
      const optionsSummaryEl = harness.byId.get('consent-options-summary')!;

      fillWrap.addContained(fillBtn);
      suggestBox.addContained(suggestYes);
      fallbackBox.addContained(fallbackConfirm);

      // Synchronous refresh lock rejects re-entrant calls while refreshing === true.
      refreshBtn.dispatch('click');
      refreshBtn.dispatch('click');
      expect(refreshCalls).toBe(1);
      resolveRefresh!([...harness.defaultState.windows]);
      await flushMicrotasks();

      // Modifier and defaultPrevented Escape keys do not trigger cancelConsent.
      expect(harness.dispatchWindow('keydown', { key: 'Escape', defaultPrevented: true })).toBe(false);
      expect(harness.dispatchWindow('keydown', { key: 'Escape', ctrlKey: true })).toBe(false);
      expect(harness.dispatchWindow('keydown', { key: 'Escape', metaKey: true })).toBe(false);
      expect(harness.dispatchWindow('keydown', { key: 'Escape', altKey: true })).toBe(false);
      expect(harness.dispatchWindow('keydown', { key: 'Escape', shiftKey: true })).toBe(false);
      expect(cancelCalls).toBe(0);

      // Focus rescue when windowTitleFillWrap hides while fillBtn is focused.
      titleInput.resetFocus();
      harness.docMock.activeElement = fillBtn;
      titleInput.value = 'Họp sản phẩm';
      titleInput.dispatch('input');
      expect(fillWrap.classList.contains('hidden')).toBe(true);
      expect(titleInput.focused()).toBe(true);

      // Focus rescue when suggestBox hides while suggestYes is focused.
      titleInput.resetFocus();
      harness.docMock.activeElement = suggestYes;
      harness.pushRawState(
        makeDefaultState({
          agendaEnabled: false,
          systemFallbackRequired: true,
          macAudioSettingsAvailable: true,
        }),
      );
      expect(suggestBox.classList.contains('hidden')).toBe(true);
      expect(titleInput.focused()).toBe(true);

      // Focus rescue when fallbackBox hides while fallbackConfirm is focused.
      titleInput.resetFocus();
      harness.docMock.activeElement = fallbackConfirm;
      harness.pushRawState(
        makeDefaultState({
          agendaEnabled: false,
          systemFallbackRequired: false,
          macAudioSettingsAvailable: true,
        }),
      );
      expect(fallbackBox.classList.contains('hidden')).toBe(true);
      expect(titleInput.focused()).toBe(true);

      // Focus rescue when macSettingsBtn hides while focused (falls back to heading when titleInput is disabled).
      titleInput.resetFocus();
      heading.resetFocus();
      titleInput.disabled = true;
      harness.docMock.activeElement = macSettingsBtn;
      harness.pushRawState(
        makeDefaultState({
          agendaEnabled: false,
          systemFallbackRequired: false,
          macAudioSettingsAvailable: false,
        }),
      );
      expect(macSettingsBtn.classList.contains('hidden')).toBe(true);
      expect(titleInput.focused()).toBe(false);
      expect(heading.focused()).toBe(true);
      titleInput.disabled = false;

      // DOM fallback link-target option text is sanitized and capped to CONSENT_OPTION_NAME_MAX_CHARS.
      projectSelect.appendChild({
        value: 'proj-dom-only',
        textContent: `\u202E\u2800${'Dự án '.normalize('NFD')}${'X'.repeat(100)}`,
        dataset: {},
      });
      projectSelect.value = 'proj-dom-only';
      projectSelect.dispatch('change');
      const summaryParts = optionsSummaryEl.textContent.split(' · ');
      expect(summaryParts).toHaveLength(4);
      expect(summaryParts[3]).toBe(`Dự án ${'X'.repeat(74)}`);
      expect(summaryParts[3]).not.toContain('\u202E');
      expect(summaryParts[3]).not.toContain('\u2800');

      // Plain Escape still cancels cleanly.
      expect(harness.dispatchWindow('keydown', { key: 'Escape' })).toBe(true);
      await flushMicrotasks();
      expect(cancelCalls).toBe(1);
    } finally {
      dispose();
      harness.cleanup();
    }
  });
});
