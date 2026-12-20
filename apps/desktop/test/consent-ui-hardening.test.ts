// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for apps/desktop/src/capture/ui/consent-ui.ts (#10527).
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { RECORDING_NOTICE } from '../src/capture/consent.ts';
import {
  bootConsentUi,
  cleanSingleLine,
  formatConsentOptionsSummary,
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

  g.document = {
    documentElement: { lang: 'vi' },
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: () => ({ value: '', textContent: '', dataset: {} }),
  };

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

      // 2. copyBtn aria-busy/re-entrancy: overlapping clicks keep aria-busy until newest copy settles, and langToggle clears aria-busy.
      copyBtn.dispatch('click');
      expect(copyCalls).toBe(1);
      expect(copyBtn.getAttribute('aria-busy')).toBe('true');

      copyBtn.dispatch('click');
      expect(copyCalls).toBe(2);
      expect(copyBtn.getAttribute('aria-busy')).toBe('true');

      // Stale copy #1 settles -> must NOT clear aria-busy or write status while copy #2 is still in-flight.
      pendingCopies[0]!.reject(new Error('stale copy'));
      await flushMicrotasks();
      expect(copyBtn.getAttribute('aria-busy')).toBe('true');
      expect(copyStatus.textContent).toBe('');

      // Active copy #2 resolves -> updates status and clears aria-busy.
      pendingCopies[1]!.resolve();
      await flushMicrotasks();
      expect(copyBtn.getAttribute('aria-busy')).toBeNull();
      expect(copyStatus.textContent).toContain('Đã sao chép thông báo');

      // Switching language while copy #3 is in-flight clears aria-busy and drops late resolution.
      copyBtn.dispatch('click');
      expect(copyBtn.getAttribute('aria-busy')).toBe('true');
      langToggle.dispatch('click');
      expect(copyBtn.getAttribute('aria-busy')).toBeNull();
      expect(copyStatus.textContent).toBe('');
      pendingCopies[2]!.resolve();
      await flushMicrotasks();
      expect(copyStatus.textContent).toBe('');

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
});
