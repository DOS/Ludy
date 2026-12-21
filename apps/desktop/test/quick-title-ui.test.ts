// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Desktop Consent UI one-click Quick Meeting Title (#9486).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { RECORDING_NOTICE } from '../src/capture/consent.ts';
import {
  bootConsentUi,
  formatMeetingStamp,
  QUICK_TITLE_COPY,
  quickMeetingTitle,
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
  type: string;
  preventDefault(): void;
  key?: string;
}

function makeFakeElement() {
  const listeners = new Map<string, Array<(ev: FakeEvent) => void>>();
  const classes = new Set<string>();
  const attrs = new Map<string, string>();
  const children: FakeOption[] = [];
  const dispatchedEvents: string[] = [];
  let curValue = '';
  let focused = false;

  return {
    textContent: '',
    checked: false,
    disabled: false,
    dataset: {} as Record<string, string>,
    get focused() {
      return focused;
    },
    resetFocus() {
      focused = false;
    },
    get dispatchedEvents() {
      return dispatchedEvents;
    },
    clearDispatchedEvents() {
      dispatchedEvents.length = 0;
    },
    setAttribute(name: string, val: string) {
      attrs.set(name, val);
    },
    removeAttribute(name: string) {
      attrs.delete(name);
    },
    getAttribute(name: string) {
      return attrs.get(name) ?? null;
    },
    focus() {
      focused = true;
    },
    classList: {
      add: (c: string) => classes.add(c),
      remove: (c: string) => classes.delete(c),
      contains: (c: string) => classes.has(c),
    },
    set innerHTML(_v: string) {
      children.length = 0;
      curValue = '';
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
    addEventListener(type: string, cb: (ev: FakeEvent) => void) {
      const list = listeners.get(type) ?? [];
      list.push(cb);
      listeners.set(type, list);
    },
    dispatch(type: string, ev: Partial<FakeEvent> = {}) {
      const full: FakeEvent = { type, preventDefault() {}, ...ev };
      for (const cb of listeners.get(type) ?? []) cb(full);
    },
    dispatchEvent(ev: Event) {
      dispatchedEvents.push(ev.type);
      const full: FakeEvent = { type: ev.type, preventDefault: () => ev.preventDefault() };
      for (const cb of listeners.get(ev.type) ?? []) cb(full);
      return true;
    },
  };
}

type FakeEl = ReturnType<typeof makeFakeElement>;

const CONSENT_ELEMENT_IDS = [
  'heading',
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
  'quick-title',
  'summary-template-select',
  'meeting-lang-vi',
  'meeting-lang-en',
  'meeting-vis-attendees',
  'meeting-vis-org',
  'link-targets-wrap',
  'project-wrap',
  'project-select',
  'party-wrap',
  'party-select',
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
  'mac-settings-btn',
  'refresh-btn',
  'cancel-btn',
  'submit-btn',
] as const;

function baseConsentState(overrides: Partial<ConsentViewState> = {}): ConsentViewState {
  return {
    busy: false,
    error: null,
    systemFallbackRequired: false,
    windows: [],
    agendaEnabled: true,
    agendaEvents: [
      {
        id: 'ev-1',
        title: 'Họp giao ban đầu tuần',
        startsAt: '2026-12-10T05:00:00.000Z',
        endsAt: '2026-12-10T05:30:00.000Z',
        joinHost: 'meet.google.com',
      },
    ],
    suggestedEventId: null,
    preselectedEventId: null,
    clearEventSelection: false,
    noticeVersion: RECORDING_NOTICE.version,
    noticeText: RECORDING_NOTICE.text,
    ...overrides,
  };
}

async function withConsentDom(
  options: {
    initial?: ConsentViewState;
    documentLang?: string;
    initialTitle?: string;
    meetingLang?: 'vi' | 'en';
  },
  run: (ctx: {
    byId: Map<string, FakeEl>;
    submitted: Array<Record<string, unknown>>;
    pushState: (state: ConsentViewState) => void;
    documentElement: { lang: string };
  }) => Promise<void>,
): Promise<void> {
  const byId = new Map<string, FakeEl>(CONSENT_ELEMENT_IDS.map((id) => [id, makeFakeElement()]));
  byId.get('window-select')!.value = 'mic-only';

  const consentSelect = byId.get('consent-method')!;
  consentSelect.appendChild({ value: 'told_at_start', textContent: 'told_at_start', dataset: {} });
  consentSelect.appendChild({ value: 'in_call_chat', textContent: 'in_call_chat', dataset: {} });
  consentSelect.value = 'in_call_chat';

  const lang = options.meetingLang ?? 'vi';
  byId.get('meeting-lang-vi')!.checked = lang === 'vi';
  byId.get('meeting-lang-en')!.checked = lang === 'en';
  byId.get('meeting-vis-attendees')!.checked = true;

  if (options.initialTitle !== undefined) {
    byId.get('title-input')!.value = options.initialTitle;
  }

  const submitted: Array<Record<string, unknown>> = [];
  let pushCb: ((state: ConsentViewState) => void) | null = null;
  const initialState = options.initial ?? baseConsentState();
  const documentElement = { lang: options.documentLang ?? 'vi' };

  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const prevDocument = g.document;
  try {
    g.document = {
      documentElement,
      getElementById: (id: string) => byId.get(id) ?? null,
      createElement: () => ({ value: '', textContent: '', dataset: {} }),
    };
    g.window = {
      ludyDesktopBridge: {
        consentInit: async () => initialState,
        consentRefreshWindows: async () => [...initialState.windows],
        consentRefreshAgenda: async () => ({
          events: [...initialState.agendaEvents],
          suggestedId: initialState.suggestedEventId ?? null,
        }),
        consentCopyNotice: async () => undefined,
        consentStart: async (draft: Record<string, unknown>) => {
          submitted.push(draft);
          return { ok: true };
        },
        consentCancel: async () => undefined,
        onConsentState: (cb: (state: ConsentViewState) => void) => {
          pushCb = cb;
          return () => undefined;
        },
      },
      addEventListener: () => undefined,
    };

    bootConsentUi();
    if (vi.isFakeTimers()) {
      await vi.advanceTimersByTimeAsync(10);
    } else {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await run({
      byId,
      submitted,
      pushState: (state) => pushCb?.(state),
      documentElement,
    });
  } finally {
    g.window = prevWindow;
    g.document = prevDocument;
  }
}

describe('quickMeetingTitle formatting & locale resolution (#9486)', () => {
  it('formats local HH:mm DD/MM timestamps for vi and en matching Chrome Extension parity', () => {
    const fixedNow = new Date(2026, 11, 10, 12, 1, 0);
    expect(formatMeetingStamp(fixedNow)).toBe('12:01 10/12');
    expect(quickMeetingTitle(fixedNow, 'vi')).toBe('Cuộc họp 12:01 10/12');
    expect(quickMeetingTitle(fixedNow, 'en')).toBe('Meeting 12:01 10/12');
  });

  it('pads single-digit hours, minutes, days, months and handles year-end boundaries cleanly', () => {
    const midnightStart = new Date(2026, 0, 5, 0, 3, 0);
    expect(formatMeetingStamp(midnightStart)).toBe('00:03 05/01');
    expect(quickMeetingTitle(midnightStart, 'vi')).toBe('Cuộc họp 00:03 05/01');
    expect(quickMeetingTitle(midnightStart, 'en')).toBe('Meeting 00:03 05/01');

    const yearEnd = new Date(2026, 11, 31, 23, 59, 0);
    expect(formatMeetingStamp(yearEnd)).toBe('23:59 31/12');
    expect(quickMeetingTitle(yearEnd, 'vi')).toBe('Cuộc họp 23:59 31/12');
    expect(quickMeetingTitle(yearEnd, 'en')).toBe('Meeting 23:59 31/12');

    // Invalid dates fall back to current valid clock instead of emitting NaN.
    const invalidFallback = quickMeetingTitle(new Date('invalid'), 'vi');
    expect(invalidFallback).toMatch(/^Cuộc họp \d{2}:\d{2} \d{2}\/\d{2}$/);
    expect(invalidFallback).not.toContain('NaN');
  });

  it('contains zero em/en dashes and falls back safely for unknown locales', () => {
    const sample = new Date(2026, 6, 4, 9, 5, 0);
    const viTitle = quickMeetingTitle(sample, 'vi');
    const enTitle = quickMeetingTitle(sample, 'en');
    const unknownTitle = quickMeetingTitle(sample, 'fr' as unknown as 'vi');

    expect(unknownTitle).toBe(viTitle);
    for (const title of [viTitle, enTitle]) {
      expect(title).not.toContain('\u2014');
      expect(title).not.toContain('\u2013');
      expect(title.length).toBeLessThanOrEqual(200);
    }
  });

  it('resolves language precedence from meeting language radios then document lang', () => {
    expect(resolveQuickTitleLanguage({ meetingLangEnChecked: true, documentLang: 'vi' })).toBe('en');
    expect(resolveQuickTitleLanguage({ meetingLangViChecked: true, documentLang: 'en-US' })).toBe('vi');
    expect(resolveQuickTitleLanguage({ documentLang: 'en-US' })).toBe('en');
    expect(resolveQuickTitleLanguage({ documentLang: 'en_GB' })).toBe('en');
    expect(resolveQuickTitleLanguage({ documentLang: 'vi-VN' })).toBe('vi');
    expect(resolveQuickTitleLanguage()).toBe('vi');

    expect(QUICK_TITLE_COPY.vi.label).toBe('Điền nhanh theo giờ');
    expect(QUICK_TITLE_COPY.en.label).toBe('Use current time');
    expect(QUICK_TITLE_COPY.vi.ariaLabel).toContain(QUICK_TITLE_COPY.vi.label);
    expect(QUICK_TITLE_COPY.en.ariaLabel).toContain(QUICK_TITLE_COPY.en.label);
  });
});

describe('consent.html & styles.css Quick Title markup, styling, and accessibility (#9486)', () => {
  it('places an accessible native button next to #title-input with >= 44px touch targets and zero inline styles', () => {
    const consentHtml = readFileSync(fileURLToPath(new URL('../src/capture/ui/consent.html', import.meta.url)), 'utf8');
    expect(consentHtml).not.toMatch(/\sstyle=/);
    expect(consentHtml).not.toContain('\u2014');
    expect(consentHtml).toContain('class="inline-row title-input-row"');
    expect(consentHtml).toMatch(
      /<div class="inline-row title-input-row">\s*<input id="title-input"[^>]*>\s*<button\s+type="button"\s+id="quick-title"\s+class="quick-title-btn"\s+aria-label="Điền nhanh theo giờ cho tên cuộc họp"/s,
    );

    const css = readFileSync(fileURLToPath(new URL('../src/capture/ui/styles.css', import.meta.url)), 'utf8');
    expect(css).toContain('.title-input-row');
    expect(css).toContain('.quick-title-btn');
    expect(css).toMatch(/\.quick-title-btn\s*\{[^}]*min-height:\s*44px;[^}]*min-width:\s*44px;/s);
    expect(css).toMatch(/\.title-input-row input\[type='text'\]\s*\{[^}]*min-height:\s*44px;/s);
  });
});

describe('consent-ui Quick Title click behavior, validation, focus, and non-overwrite (#9486)', () => {
  it('populates #title-input deterministically in vi/en, clears validation, dispatches input, focuses input, and submits cleanly', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 10, 12, 1, 0));
    try {
      await withConsentDom({ meetingLang: 'vi' }, async ({ byId, submitted }) => {
        const titleInput = byId.get('title-input')!;
        const quickBtn = byId.get('quick-title')!;
        const errorBox = byId.get('error-box')!;

        expect(quickBtn.textContent).toBe(QUICK_TITLE_COPY.vi.label);
        expect(quickBtn.getAttribute('aria-label')).toBe(QUICK_TITLE_COPY.vi.ariaLabel);

        // Submit empty title first to put #title-input into invalid validation state.
        byId.get('consent-form')!.dispatch('submit');
        expect(titleInput.getAttribute('aria-invalid')).toBe('true');
        expect(errorBox.classList.contains('hidden')).toBe(false);
        expect(submitted).toHaveLength(0);

        titleInput.resetFocus();
        titleInput.clearDispatchedEvents();

        // Click #quick-title in default Vietnamese mode.
        quickBtn.dispatch('click');
        expect(titleInput.value).toBe('Cuộc họp 12:01 10/12');
        expect(titleInput.getAttribute('aria-invalid')).toBeNull();
        expect(errorBox.classList.contains('hidden')).toBe(true);
        expect(errorBox.textContent).toBe('');
        expect(titleInput.dispatchedEvents).toEqual(['input']);
        expect(titleInput.focused).toBe(true);

        // Switch meeting language to English and click #quick-title again.
        byId.get('meeting-lang-vi')!.checked = false;
        byId.get('meeting-lang-en')!.checked = true;
        titleInput.resetFocus();
        titleInput.clearDispatchedEvents();
        quickBtn.dispatch('click');
        expect(titleInput.value).toBe('Meeting 12:01 10/12');
        expect(titleInput.dispatchedEvents).toEqual(['input']);
        expect(titleInput.focused).toBe(true);

        // Complete consent and submit with the quick-filled title.
        byId.get('consent-agreed')!.checked = true;
        byId.get('consent-form')!.dispatch('submit');
        await vi.advanceTimersByTimeAsync(10);
        expect(submitted).toHaveLength(1);
        expect(submitted[0]?.title).toBe('Meeting 12:01 10/12');
        expect(submitted[0]?.language).toBe('en');
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('syncs button copy to English when document lang is en', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 10, 14, 30, 0));
    try {
      await withConsentDom({ documentLang: 'en', meetingLang: 'en' }, async ({ byId }) => {
        const quickBtn = byId.get('quick-title')!;
        expect(quickBtn.textContent).toBe(QUICK_TITLE_COPY.en.label);
        expect(quickBtn.getAttribute('aria-label')).toBe(QUICK_TITLE_COPY.en.ariaLabel);

        quickBtn.dispatch('click');
        expect(byId.get('title-input')!.value).toBe('Meeting 14:30 10/12');
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('never auto-overwrites existing or calendar-prefilled titles, and preserves Quick Title across refreshes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 10, 15, 45, 0));
    try {
      // 1. Existing manual title is untouched on init, state push, and agenda prefill unless Quick Title is clicked.
      await withConsentDom(
        {
          initialTitle: 'Họp riêng với khách hàng',
          initial: baseConsentState({ suggestedEventId: 'ev-1' }),
        },
        async ({ byId, pushState }) => {
          const titleInput = byId.get('title-input')!;
          expect(titleInput.value).toBe('Họp riêng với khách hàng');

          pushState(baseConsentState({ preselectedEventId: 'ev-1' }));
          expect(titleInput.value).toBe('Họp riêng với khách hàng');

          byId.get('suggest-yes')!.dispatch('click');
          expect(titleInput.value).toBe('Họp riêng với khách hàng');

          // Explicit click replaces the title and moves focus to #title-input.
          titleInput.resetFocus();
          byId.get('quick-title')!.dispatch('click');
          expect(titleInput.value).toBe('Cuộc họp 15:45 10/12');
          expect(titleInput.focused).toBe(true);
        },
      );

      // 2. Empty title still receives calendar prefill normally; clicking Quick Title later overrides and resists preselected refresh overwrite.
      await withConsentDom(
        {
          initial: baseConsentState({ preselectedEventId: null }),
        },
        async ({ byId, pushState }) => {
          const titleInput = byId.get('title-input')!;
          expect(titleInput.value).toBe('');

          byId.get('agenda-select')!.value = '0';
          byId.get('agenda-select')!.dispatch('change');
          expect(titleInput.value).toBe('Họp giao ban đầu tuần');

          // Explicit Quick Title replaces calendar title and clears lastAutoFilledTitle.
          byId.get('quick-title')!.dispatch('click');
          expect(titleInput.value).toBe('Cuộc họp 15:45 10/12');

          // Subsequent preselected event push must not overwrite user's quick title.
          pushState(baseConsentState({ preselectedEventId: 'ev-1' }));
          expect(titleInput.value).toBe('Cuộc họp 15:45 10/12');
        },
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
