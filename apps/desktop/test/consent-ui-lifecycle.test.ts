// SPDX-License-Identifier: AGPL-3.0-only
// Lifecycle, bounds, epoch-fencing, payload-validation, and accessibility tests for consent-ui.ts (#11009).
import { describe, expect, it } from 'vitest';
import { RECORDING_NOTICE } from '../src/capture/consent.ts';
import {
  bootConsentUi,
  MAX_CONSENT_AGENDA_EVENTS,
  MAX_CONSENT_LINK_TARGETS,
  MAX_CONSENT_WINDOWS,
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

function makeTrackedElement(id: string) {
  const listeners = new Map<string, Set<FakeListener>>();
  const classes = new Set<string>();
  const attrs = new Map<string, string>();
  const children: FakeOption[] = [];
  let curValue = '';
  let focused = false;

  return {
    id,
    textContent: '',
    checked: false,
    disabled: false,
    dataset: {} as Record<string, string>,
    focused: () => focused,
    resetFocus: () => {
      focused = false;
    },
    setAttribute: (k: string, v: string) => attrs.set(k, v),
    removeAttribute: (k: string) => attrs.delete(k),
    getAttribute: (k: string) => attrs.get(k) ?? null,
    classList: {
      add: (c: string) => classes.add(c),
      remove: (c: string) => classes.delete(c),
      contains: (c: string) => classes.has(c),
    },
    replaceChildren(...nodes: FakeOption[]) {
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
  consentInit?: () => Promise<unknown>;
  consentRefreshWindows?: () => Promise<unknown>;
  consentRefreshAgenda?: () => Promise<unknown>;
  consentRefreshLinkTargets?: () => Promise<unknown>;
  consentCopyNotice?: (language: 'vi' | 'en') => Promise<void>;
  consentStart?: (
    draft: Record<string, unknown>,
  ) => Promise<{ ok: boolean; error?: string; systemFallbackRequired?: boolean; macAudioSettingsAvailable?: boolean }>;
  consentCancel?: () => Promise<void>;
}) {
  const byId = new Map<string, TrackedElement>();
  for (const id of [...REQUIRED_ELEMENT_IDS, ...OPTIONAL_ELEMENT_IDS]) {
    byId.set(id, makeTrackedElement(id));
  }

  const templateSelect = byId.get('summary-template-select')!;
  for (const code of ['general', 'briefing', 'customer', 'supplier', 'one_on_one']) {
    templateSelect.appendChild({ value: code, textContent: code, dataset: {} });
  }
  templateSelect.value = 'general';

  byId.get('meeting-lang-vi')!.checked = true;
  byId.get('meeting-vis-attendees')!.checked = true;

  const consentMethodEl = byId.get('consent-method')!;
  consentMethodEl.appendChild({ value: 'told_at_start', textContent: 'told_at_start', dataset: {} });
  consentMethodEl.appendChild({ value: 'in_call_chat', textContent: 'in_call_chat', dataset: {} });
  consentMethodEl.value = 'told_at_start';

  const defaultState = makeDefaultState();
  const winListeners = new Map<string, Set<FakeListener>>();
  const stateSubscribers = new Set<(s: unknown) => void>();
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
      consentInit: () => (options?.consentInit ? options.consentInit() : Promise.resolve(defaultState)),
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
      onConsentState: (cb: (s: unknown) => void) => {
        stateSubscribers.add(cb);
        return () => {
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

  return {
    byId,
    defaultState,
    startDrafts,
    pushState: (state: unknown) => {
      for (const cb of Array.from(stateSubscribers)) cb(state);
    },
    cleanup: () => {
      g.window = prevWindow;
      g.document = prevDocument;
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe('consent-ui lifecycle hardening (#11009)', () => {
  it('prevents hidden agendaSelect and fallbackConfirm values from leaking across org/state transitions', async () => {
    const harness = makeHarness();
    let dispose: () => void = () => undefined;
    try {
      dispose = bootConsentUi();
      await flushMicrotasks();

      const agendaWrap = harness.byId.get('agenda-wrap')!;
      const agendaSelect = harness.byId.get('agenda-select')!;
      const suggestBox = harness.byId.get('suggest-box')!;
      const suggestTitle = harness.byId.get('suggest-title')!;
      const suggestDetail = harness.byId.get('suggest-detail')!;
      const suggestYes = harness.byId.get('suggest-yes')!;
      const agendaHint = harness.byId.get('agenda-hint')!;
      const windowSelect = harness.byId.get('window-select')!;
      const titleInput = harness.byId.get('title-input')!;
      const fallbackConfirm = harness.byId.get('fallback-confirm')!;
      const form = harness.byId.get('consent-form')!;

      // Select agenda event and tick fallbackConfirm while both features are enabled.
      agendaSelect.value = '0';
      agendaSelect.dispatch('change');
      expect(agendaSelect.selectedOptions[0]?.dataset.agendaId).toBe('ev-1');

      harness.pushState(makeDefaultState({ systemFallbackRequired: true, error: 'Cần xác nhận ghi âm hệ thống' }));
      fallbackConfirm.checked = true;

      // Switch to an org where agendaEnabled === false and systemFallbackRequired === false (without clearEventSelection).
      harness.pushState(
        makeDefaultState({
          agendaEnabled: false,
          systemFallbackRequired: false,
          suggestedEventId: 'ev-1',
          error: null,
        }),
      );

      // Hidden agenda DOM state and suggestion UI are completely cleared and hidden.
      expect(agendaWrap.classList.contains('hidden')).toBe(true);
      expect(agendaSelect.options).toHaveLength(0);
      expect(agendaSelect.value).toBe('');
      expect(suggestBox.classList.contains('hidden')).toBe(true);
      expect(agendaHint.classList.contains('hidden')).toBe(true);
      expect(suggestTitle.textContent).toBe('');
      expect(suggestDetail.textContent).toBe('');

      // Even if a stale DOM option or checkbox tick remains, clicking suggestYes or submitting omits agendaId and allowSystemFallback.
      suggestYes.dispatch('click');
      agendaSelect.appendChild({ value: 'stale', textContent: 'Stale', dataset: { agendaId: 'ev-stale' } });
      agendaSelect.value = 'stale';
      expect(fallbackConfirm.checked).toBe(true);

      titleInput.value = 'Cuộc họp tổ chức mới';
      form.dispatch('submit');
      await flushMicrotasks();
      expect(harness.startDrafts).toHaveLength(1);
      expect('agendaId' in harness.startDrafts[0]!).toBe(false);
      expect('allowSystemFallback' in harness.startDrafts[0]!).toBe(false);

      // When systemFallbackRequired is true on mic-only, allowSystemFallback is still omitted even if fallbackConfirm is checked.
      harness.pushState(makeDefaultState({ agendaEnabled: false, systemFallbackRequired: true, error: 'Cần xác nhận' }));
      windowSelect.value = 'mic-only';
      windowSelect.dispatch('change');
      fallbackConfirm.checked = true;
      titleInput.value = 'Cuộc họp chỉ micro';
      form.dispatch('submit');
      await flushMicrotasks();
      expect(harness.startDrafts).toHaveLength(2);
      expect(harness.startDrafts[1]?.source).toBe('microphone');
      expect('allowSystemFallback' in harness.startDrafts[1]!).toBe(false);

      // When systemFallbackRequired is true on a real window with explicit tick, allowSystemFallback: true is sent.
      windowSelect.value = 'pid:101';
      windowSelect.dispatch('change');
      fallbackConfirm.checked = true;
      titleInput.value = 'Cuộc họp cần fallback';
      form.dispatch('submit');
      await flushMicrotasks();
      expect(harness.startDrafts).toHaveLength(3);
      expect(harness.startDrafts[2]?.allowSystemFallback).toBe(true);
    } finally {
      dispose();
      harness.cleanup();
    }
  });

  it('bounds, deduplicates, trims IDs, and skips empty labels/IDs across window, agenda, and link-target lists', async () => {
    const windows = [
      { hwnd: 'empty-1', pid: 10, client: 'zoom', appName: '  \u200B  ', title: '\u202E' },
      { hwnd: 'valid-same-pid', pid: 10, client: 'zoom', appName: 'Zoom', title: 'Họp đầu tiên - Zoom' },
      { hwnd: 'dup-pid', pid: 10, client: 'zoom', appName: 'Zoom', title: 'Trùng PID' },
      ...Array.from({ length: MAX_CONSENT_WINDOWS + 20 }, (_, i) => ({
        hwnd: `h-${i}`,
        pid: 100 + i,
        client: 'slack',
        appName: 'Slack',
        title: `Huddle ${i}`,
      })),
    ];

    const agendaEvents = [
      { id: '   ', title: 'ID toàn khoảng trắng', startsAt: '', endsAt: '', joinHost: null },
      { id: 'ev-empty-title', title: '\u200B\u202E  ', startsAt: '', endsAt: '', joinHost: null },
      { id: '  ev-pad  ', title: 'Sự kiện có khoảng trắng ID', startsAt: '', endsAt: '', joinHost: 'meet.google.com' },
      { id: 'ev-pad', title: 'Sự kiện trùng ID', startsAt: '', endsAt: '', joinHost: null },
      { title: 'Sự kiện không có ID', startsAt: '', endsAt: '', joinHost: null },
      ...Array.from({ length: MAX_CONSENT_AGENDA_EVENTS + 30 }, (_, i) => ({
        id: `ev-bulk-${i}`,
        title: `Lịch ${i}`,
        startsAt: '',
        endsAt: '',
        joinHost: null,
      })),
    ];

    const projects = [
      { id: '   ', name: 'ID trống' },
      { id: 'proj-empty', name: '\u200B\u202E' },
      { id: '  proj-pad  ', name: '  Dự án Trimmed  ' },
      { id: 'proj-pad', name: 'Dự án Trùng' },
      ...Array.from({ length: MAX_CONSENT_LINK_TARGETS + 40 }, (_, i) => ({
        id: `proj-${i}`,
        name: `Dự án ${i}`,
      })),
    ];

    const parties = [
      { id: '', name: 'ID rỗng' },
      { id: 'party-empty', name: '   ' },
      { id: '  party-pad  ', name: 'Khách hàng Trimmed' },
      { id: 'party-pad', name: 'Khách hàng Trùng' },
      ...Array.from({ length: MAX_CONSENT_LINK_TARGETS + 40 }, (_, i) => ({
        id: `party-${i}`,
        name: `Khách hàng ${i}`,
      })),
    ];

    const harness = makeHarness({
      consentInit: async () =>
        makeDefaultState({
          windows,
          agendaEnabled: true,
          agendaEvents,
          suggestedEventId: '  ev-pad  ',
          linkTargets: { projects, parties },
        }),
    });

    let dispose: () => void = () => undefined;
    try {
      dispose = bootConsentUi();
      await flushMicrotasks();

      const windowSelect = harness.byId.get('window-select')!;
      const agendaSelect = harness.byId.get('agenda-select')!;
      const projectSelect = harness.byId.get('project-select')!;
      const partySelect = harness.byId.get('party-select')!;
      const suggestBox = harness.byId.get('suggest-box')!;
      const suggestTitle = harness.byId.get('suggest-title')!;
      const optionsSummaryEl = harness.byId.get('consent-options-summary')!;
      const titleInput = harness.byId.get('title-input')!;
      const form = harness.byId.get('consent-form')!;

      // Windows: capped at MAX_CONSENT_WINDOWS + 1 mic-only; valid pid:10 kept once, empty-label skipped.
      expect(windowSelect.options).toHaveLength(MAX_CONSENT_WINDOWS + 1);
      expect(windowSelect.options[0]?.value).toBe('pid:10');
      expect(windowSelect.options[0]?.textContent).toBe('Zoom: Họp đầu tiên - Zoom');
      expect(windowSelect.options.filter((o) => o.value === 'pid:10')).toHaveLength(1);
      expect(windowSelect.options.at(-1)?.value).toBe('mic-only');

      // Agenda: capped at MAX_CONSENT_AGENDA_EVENTS + 1 none option; trimmed ID stored; duplicates and empty skipped; no-ID kept.
      expect(agendaSelect.options).toHaveLength(MAX_CONSENT_AGENDA_EVENTS + 1);
      expect(agendaSelect.options[1]?.dataset.agendaId).toBe('ev-pad');
      expect(agendaSelect.options[1]?.dataset.title).toBe('Sự kiện có khoảng trắng ID');
      expect(agendaSelect.options.filter((o) => o.dataset.agendaId === 'ev-pad')).toHaveLength(1);
      expect(agendaSelect.options[2]?.dataset.agendaId).toBeUndefined();
      expect(agendaSelect.options[2]?.dataset.title).toBe('Sự kiện không có ID');

      // Suggestion matches trimmed suggestedEventId.
      expect(suggestBox.classList.contains('hidden')).toBe(false);
      expect(suggestTitle.textContent).toBe('Sự kiện có khoảng trắng ID');

      // Link targets: capped at MAX_CONSENT_LINK_TARGETS + 1 none option; trimmed opt.value stored; duplicates and empty skipped.
      expect(projectSelect.options).toHaveLength(MAX_CONSENT_LINK_TARGETS + 1);
      expect(projectSelect.options[1]?.value).toBe('proj-pad');
      expect(projectSelect.options[1]?.textContent).toBe('Dự án Trimmed');
      expect(projectSelect.options.filter((o) => o.value === 'proj-pad')).toHaveLength(1);

      expect(partySelect.options).toHaveLength(MAX_CONSENT_LINK_TARGETS + 1);
      expect(partySelect.options[1]?.value).toBe('party-pad');
      expect(partySelect.options[1]?.textContent).toBe('Khách hàng Trimmed');
      expect(partySelect.options.filter((o) => o.value === 'party-pad')).toHaveLength(1);

      // Selecting trimmed options updates options summary and submits trimmed IDs.
      agendaSelect.value = '0';
      agendaSelect.dispatch('change');
      projectSelect.value = 'proj-pad';
      projectSelect.dispatch('change');
      partySelect.value = 'party-pad';
      partySelect.dispatch('change');
      expect(optionsSummaryEl.textContent).toContain('Dự án Trimmed');
      expect(optionsSummaryEl.textContent).toContain('Khách hàng Trimmed');

      titleInput.value = 'Họp kiểm tra giới hạn';
      form.dispatch('submit');
      await flushMicrotasks();
      expect(harness.startDrafts).toHaveLength(1);
      expect(harness.startDrafts[0]).toMatchObject({
        agendaId: 'ev-pad',
        projectId: 'proj-pad',
        partyId: 'party-pad',
      });
    } finally {
      dispose();
      harness.cleanup();
    }
  });

  it('fences stale in-flight consentStart resolutions/rejections via submitSeq and disables copyBtn while copying', async () => {
    const pendingStarts: Array<{
      resolve: (res: { ok: boolean; error?: string }) => void;
      reject: (err: Error) => void;
    }> = [];
    const pendingCopies: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];

    const harness = makeHarness({
      consentStart: () =>
        new Promise((resolve, reject) => {
          pendingStarts.push({ resolve, reject });
        }),
      consentCopyNotice: () =>
        new Promise((resolve, reject) => {
          pendingCopies.push({ resolve, reject });
        }),
    });

    let dispose: () => void = () => undefined;
    try {
      dispose = bootConsentUi();
      await flushMicrotasks();

      const titleInput = harness.byId.get('title-input')!;
      const form = harness.byId.get('consent-form')!;
      const submitBtn = harness.byId.get('submit-btn')!;
      const errorBox = harness.byId.get('error-box')!;
      const copyBtn = harness.byId.get('copy-notice')!;
      const copyStatus = harness.byId.get('copy-status')!;
      const langToggle = harness.byId.get('lang-toggle')!;

      // 1. Start submit #1, then push a new consent session (clearEventSelection: true) before submit #1 settles.
      titleInput.value = 'Phiên cũ 1';
      form.dispatch('submit');
      expect(pendingStarts).toHaveLength(1);
      expect(submitBtn.disabled).toBe(true);
      expect(form.getAttribute('aria-busy')).toBe('true');

      harness.pushState(makeDefaultState({ clearEventSelection: true, busy: false }));
      expect(form.getAttribute('aria-busy')).toBeNull();
      expect(submitBtn.getAttribute('aria-busy')).toBeNull();

      // User enters a new title for session #2; stale submit #1 resolves { ok: true } -> MUST NOT wipe titleInput.
      titleInput.value = 'Phiên mới 2';
      titleInput.dispatch('input');
      expect(submitBtn.disabled).toBe(false);
      pendingStarts[0]!.resolve({ ok: true });
      await flushMicrotasks();
      expect(titleInput.value).toBe('Phiên mới 2');

      // 2. Start submit #2, push clearEventSelection: true, start submit #3, then reject stale submit #2 -> MUST NOT show error or unlock submit #3.
      form.dispatch('submit');
      expect(pendingStarts).toHaveLength(2);
      harness.pushState(makeDefaultState({ clearEventSelection: true, busy: false }));

      titleInput.value = 'Phiên mới 3';
      titleInput.dispatch('input');
      form.dispatch('submit');
      expect(pendingStarts).toHaveLength(3);
      expect(submitBtn.disabled).toBe(true);
      expect(form.getAttribute('aria-busy')).toBe('true');

      pendingStarts[1]!.reject(new Error('stale failure'));
      await flushMicrotasks();
      expect(errorBox.classList.contains('hidden')).toBe(true);
      expect(errorBox.textContent).toBe('');
      expect(submitBtn.disabled).toBe(true);
      expect(form.getAttribute('aria-busy')).toBe('true');

      // Resolve active submit #3 cleanly.
      pendingStarts[2]!.resolve({ ok: true });
      await flushMicrotasks();
      expect(titleInput.value).toBe('');
      expect(form.getAttribute('aria-busy')).toBeNull();

      // 3. copyBtn is disabled while copying and re-enabled on settle, langToggle, or clearEventSelection.
      expect(copyBtn.disabled).toBe(false);
      copyBtn.dispatch('click');
      expect(copyBtn.disabled).toBe(true);
      expect(copyBtn.getAttribute('aria-busy')).toBe('true');
      expect(langToggle.disabled).toBe(false);

      pendingCopies[0]!.resolve();
      await flushMicrotasks();
      expect(copyBtn.disabled).toBe(false);
      expect(copyBtn.getAttribute('aria-busy')).toBeNull();
      expect(copyStatus.textContent).toContain('Đã sao chép thông báo');

      // langToggle during in-flight copy immediately re-enables copyBtn and drops late copy resolution.
      copyBtn.dispatch('click');
      expect(copyBtn.disabled).toBe(true);
      langToggle.dispatch('click');
      expect(copyBtn.disabled).toBe(false);
      expect(copyBtn.getAttribute('aria-busy')).toBeNull();
      pendingCopies[1]!.resolve();
      await flushMicrotasks();
      expect(copyStatus.textContent).toBe('');
      expect(copyBtn.disabled).toBe(false);

      // clearEventSelection during in-flight copy also resets copying and re-enables copyBtn.
      copyBtn.dispatch('click');
      expect(copyBtn.disabled).toBe(true);
      harness.pushState(makeDefaultState({ clearEventSelection: true }));
      expect(copyBtn.disabled).toBe(false);
      expect(copyBtn.getAttribute('aria-busy')).toBeNull();
      pendingCopies[2]!.reject(new Error('stale copy error'));
      await flushMicrotasks();
      expect(copyStatus.textContent).toBe('');
    } finally {
      dispose();
      harness.cleanup();
    }
  });

  it('validates malformed refresh payloads without clobbering state and preserves mandatory systemFallbackRequired messaging', async () => {
    let refreshMode: 'malformed' | 'half-bad-events' | 'half-bad-suggested' | 'valid' = 'malformed';

    const harness = makeHarness({
      consentInit: async () =>
        makeDefaultState({
          systemFallbackRequired: true,
          error: 'Cần bật ghi toàn bộ âm thanh máy tính',
        }),
      consentRefreshWindows: async () =>
        refreshMode === 'malformed'
          ? 'not-an-array'
          : [{ hwnd: '2', pid: 202, client: 'teams', appName: 'Teams', title: 'Họp cập nhật - Teams' }],
      consentRefreshAgenda: async () => {
        if (refreshMode === 'malformed') {
          return { events: 'not-an-array', suggestedId: 99999 };
        }
        if (refreshMode === 'half-bad-events') {
          return { events: 'not-an-array', suggestedId: null };
        }
        if (refreshMode === 'half-bad-suggested') {
          return { events: [], suggestedId: 99999 };
        }
        return {
          events: [
            {
              id: 'ev-2',
              title: 'Lịch sau làm mới',
              startsAt: '2026-12-18T11:00:00.000Z',
              endsAt: '2026-12-18T11:30:00.000Z',
              joinHost: null,
            },
          ],
          suggestedId: 'ev-2',
        };
      },
      consentRefreshLinkTargets: async () =>
        refreshMode === 'malformed'
          ? ['invalid-array-not-record']
          : {
              projects: [{ id: 'proj-2', name: 'Dự án Sau Làm Mới' }],
              parties: [{ id: 'party-2', name: 'Khách hàng Sau Làm Mới' }],
            },
    });

    let dispose: () => void = () => undefined;
    try {
      dispose = bootConsentUi();
      await flushMicrotasks();

      const refreshBtn = harness.byId.get('refresh-btn')!;
      const windowSelect = harness.byId.get('window-select')!;
      const agendaSelect = harness.byId.get('agenda-select')!;
      const suggestBox = harness.byId.get('suggest-box')!;
      const projectSelect = harness.byId.get('project-select')!;
      const fallbackBox = harness.byId.get('fallback-box')!;
      const fallbackText = harness.byId.get('fallback-text')!;
      const fallbackConfirm = harness.byId.get('fallback-confirm')!;
      const errorBox = harness.byId.get('error-box')!;
      const titleInput = harness.byId.get('title-input')!;
      const form = harness.byId.get('consent-form')!;

      expect(fallbackBox.classList.contains('hidden')).toBe(false);
      expect(fallbackText.textContent).toBe('Cần bật ghi toàn bộ âm thanh máy tính');
      expect(suggestBox.classList.contains('hidden')).toBe(false);

      // 1. Malformed refresh payloads preserve previous valid lists, preserve fallbackText, and surface partial refresh error.
      refreshBtn.dispatch('click');
      await flushMicrotasks();
      expect(windowSelect.options.map((o) => o.value)).toEqual(['pid:101', 'mic-only']);
      expect(agendaSelect.options[1]?.dataset.agendaId).toBe('ev-1');
      expect(suggestBox.classList.contains('hidden')).toBe(false);
      expect(projectSelect.options[1]?.value).toBe('proj-1');
      expect(fallbackText.textContent).toBe('Cần bật ghi toàn bộ âm thanh máy tính');
      expect(errorBox.classList.contains('hidden')).toBe(false);
      expect(errorBox.textContent).toContain('Không thể làm mới toàn bộ danh sách');

      // 1b. Half-malformed agenda payloads atomically preserve both agendaEvents and suggestedEventId.
      refreshMode = 'half-bad-events';
      refreshBtn.dispatch('click');
      await flushMicrotasks();
      expect(agendaSelect.options[1]?.dataset.agendaId).toBe('ev-1');
      expect(suggestBox.classList.contains('hidden')).toBe(false);
      expect(errorBox.textContent).toContain('Không thể làm mới toàn bộ danh sách');

      refreshMode = 'half-bad-suggested';
      refreshBtn.dispatch('click');
      await flushMicrotasks();
      expect(agendaSelect.options[1]?.dataset.agendaId).toBe('ev-1');
      expect(suggestBox.classList.contains('hidden')).toBe(false);
      expect(errorBox.textContent).toContain('Không thể làm mới toàn bộ danh sách');

      // 2. Subsequent valid refresh merges fresh data, clears partial refresh error, and still preserves fallbackText.
      refreshMode = 'valid';
      refreshBtn.dispatch('click');
      await flushMicrotasks();
      expect(windowSelect.options.map((o) => o.value)).toEqual(['pid:202', 'mic-only']);
      expect(agendaSelect.options[1]?.dataset.agendaId).toBe('ev-2');
      expect(projectSelect.options[1]?.value).toBe('proj-2');
      expect(fallbackText.textContent).toBe('Cần bật ghi toàn bộ âm thanh máy tính');
      expect(errorBox.classList.contains('hidden')).toBe(true);

      // 3. Mandatory systemFallbackRequired validation error stays intact across a clean refresh while unchecked.
      titleInput.value = 'Cuộc họp cần xác nhận fallback';
      fallbackConfirm.checked = false;
      form.dispatch('submit');
      expect(fallbackConfirm.getAttribute('aria-invalid')).toBe('true');
      expect(errorBox.textContent).toContain('Vui lòng đánh dấu xác nhận ghi toàn bộ âm thanh máy tính');

      refreshBtn.dispatch('click');
      await flushMicrotasks();
      expect(fallbackText.textContent).toBe('Cần bật ghi toàn bộ âm thanh máy tính');
      expect(errorBox.classList.contains('hidden')).toBe(false);
      expect(errorBox.textContent).toContain('Vui lòng đánh dấu xác nhận ghi toàn bộ âm thanh máy tính');
    } finally {
      dispose();
      harness.cleanup();
    }
  });

  it('enforces form accessibility: aria-describedby preservation, notice lang (WCAG 3.1.2), form/submit aria-busy, and langToggle disabled states', async () => {
    let resolveInit: ((state: ConsentViewState) => void) | null = null;
    let resolveStart: ((res: { ok: boolean }) => void) | null = null;
    let resolveCancel: (() => void) | null = null;

    const harness = makeHarness({
      consentInit: () =>
        new Promise((resolve) => {
          resolveInit = resolve;
        }),
      consentStart: () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
      consentCancel: () =>
        new Promise((resolve) => {
          resolveCancel = resolve;
        }),
    });

    let dispose: () => void = () => undefined;
    try {
      const titleInput = harness.byId.get('title-input')!;
      titleInput.setAttribute('aria-describedby', 'title-hint');

      dispose = bootConsentUi();

      const form = harness.byId.get('consent-form')!;
      const submitBtn = harness.byId.get('submit-btn')!;
      const joinUrlInput = harness.byId.get('join-url-input')!;
      const noticeText = harness.byId.get('notice-text')!;
      const langToggle = harness.byId.get('lang-toggle')!;
      const cancelBtn = harness.byId.get('cancel-btn')!;

      // Before init resolves (unloaded): langToggle is disabled and clicks are ignored.
      expect(langToggle.disabled).toBe(true);
      langToggle.dispatch('click');
      expect(noticeText.getAttribute('lang')).toBeNull();

      // Resolve init: noticeText gets lang="vi" and langToggle unlocks.
      resolveInit!(makeDefaultState());
      await flushMicrotasks();
      expect(noticeText.getAttribute('lang')).toBe('vi');
      expect(langToggle.disabled).toBe(false);
      expect(form.getAttribute('aria-busy')).toBeNull();
      expect(submitBtn.getAttribute('aria-busy')).toBeNull();

      // Toggling notice language updates noticeText lang="en" -> "vi" (WCAG 3.1.2).
      langToggle.dispatch('click');
      expect(noticeText.getAttribute('lang')).toBe('en');
      langToggle.dispatch('click');
      expect(noticeText.getAttribute('lang')).toBe('vi');

      // Invalid field appends errorBox.id while preserving prior aria-describedby tokens without duplication, and restores on fix.
      titleInput.value = '';
      form.dispatch('submit');
      expect(titleInput.getAttribute('aria-invalid')).toBe('true');
      expect(titleInput.getAttribute('aria-describedby')).toBe('title-hint error-box');

      form.dispatch('submit');
      expect(titleInput.getAttribute('aria-describedby')).toBe('title-hint error-box');

      titleInput.value = 'Cuộc họp hợp lệ';
      titleInput.dispatch('input');
      expect(titleInput.getAttribute('aria-invalid')).toBeNull();
      expect(titleInput.getAttribute('aria-describedby')).toBe('title-hint');

      // Field without prior aria-describedby adds error-box on invalid and removes attribute completely on fix.
      joinUrlInput.value = 'http://insecure.example/meet';
      form.dispatch('submit');
      expect(joinUrlInput.getAttribute('aria-invalid')).toBe('true');
      expect(joinUrlInput.getAttribute('aria-describedby')).toBe('error-box');

      joinUrlInput.value = '';
      joinUrlInput.dispatch('input');
      expect(joinUrlInput.getAttribute('aria-invalid')).toBeNull();
      expect(joinUrlInput.getAttribute('aria-describedby')).toBeNull();

      // Clean refresh and clearEventSelection clear dangling aria-invalid / restore aria-describedby.
      titleInput.value = '';
      form.dispatch('submit');
      expect(titleInput.getAttribute('aria-invalid')).toBe('true');
      expect(titleInput.getAttribute('aria-describedby')).toBe('title-hint error-box');
      harness.byId.get('refresh-btn')!.dispatch('click');
      await flushMicrotasks();
      expect(titleInput.getAttribute('aria-invalid')).toBeNull();
      expect(titleInput.getAttribute('aria-describedby')).toBe('title-hint');

      form.dispatch('submit');
      expect(titleInput.getAttribute('aria-invalid')).toBe('true');
      harness.pushState(makeDefaultState({ clearEventSelection: true }));
      expect(titleInput.getAttribute('aria-invalid')).toBeNull();
      expect(titleInput.getAttribute('aria-describedby')).toBe('title-hint');
      titleInput.value = 'Cuộc họp hợp lệ';
      titleInput.dispatch('input');

      // Busy via state push sets aria-busy="true" on form and submitBtn and disables langToggle.
      harness.pushState(makeDefaultState({ busy: true }));
      expect(form.getAttribute('aria-busy')).toBe('true');
      expect(submitBtn.getAttribute('aria-busy')).toBe('true');
      expect(langToggle.disabled).toBe(true);
      langToggle.dispatch('click');
      expect(noticeText.getAttribute('lang')).toBe('vi');

      harness.pushState(makeDefaultState({ busy: false }));
      expect(form.getAttribute('aria-busy')).toBeNull();
      expect(submitBtn.getAttribute('aria-busy')).toBeNull();
      expect(langToggle.disabled).toBe(false);

      // Busy via submitting sets aria-busy="true" on form and submitBtn and disables langToggle.
      form.dispatch('submit');
      expect(form.getAttribute('aria-busy')).toBe('true');
      expect(submitBtn.getAttribute('aria-busy')).toBe('true');
      expect(langToggle.disabled).toBe(true);
      langToggle.dispatch('click');
      expect(noticeText.getAttribute('lang')).toBe('vi');

      resolveStart!({ ok: true });
      await flushMicrotasks();
      expect(form.getAttribute('aria-busy')).toBeNull();
      expect(submitBtn.getAttribute('aria-busy')).toBeNull();
      expect(langToggle.disabled).toBe(false);

      // Cancelling disables langToggle until consentCancel settles.
      cancelBtn.dispatch('click');
      expect(langToggle.disabled).toBe(true);
      langToggle.dispatch('click');
      expect(noticeText.getAttribute('lang')).toBe('vi');
      resolveCancel!();
      await flushMicrotasks();
      expect(langToggle.disabled).toBe(false);
    } finally {
      dispose();
      harness.cleanup();
    }
  });
});
