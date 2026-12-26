// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for Web Meetings quick-start parity (#9655):
// one-click quick title on /meetings/record and /meetings upload form, plus idle-state upcoming calendar quick-pick strip.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type FormEvent, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgendaEvent } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  clampMeetingTitle,
  formatMeetingQuickStamp,
  formatQuickMeetingTitle,
  MAX_UPCOMING_QUICK_PICK,
  resolveQuickTitleLocale,
  selectUpcomingQuickPickEvents,
} from '../src/lib/meeting-quick-title.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const AGENDA_1 = '00000000-0000-4000-8000-000000009651';
const AGENDA_2 = '00000000-0000-4000-8000-000000009652';
const AGENDA_3 = '00000000-0000-4000-8000-000000009653';
const AGENDA_4 = '00000000-0000-4000-8000-000000009654';
const AGENDA_5 = '00000000-0000-4000-8000-000000009655';
const AGENDA_6 = '00000000-0000-4000-8000-000000009656';
const AGENDA_RECORDED = '00000000-0000-4000-8000-000000009657';
const RECORDED_MEETING = '00000000-0000-4000-8000-000000009690';
const CREATED_MEETING = '00000000-0000-4000-8000-000000009699';

function makeEvent(overrides: Partial<AgendaEvent> & { id: string; title: string }): AgendaEvent {
  return {
    startsAt: '2026-12-17T03:00:00+07:00',
    endsAt: '2026-12-17T03:30:00+07:00',
    timeZone: 'Asia/Ho_Chi_Minh',
    joinUrl: 'https://meet.google.com/abc-defg-hij',
    invitees: 3,
    meetingId: null,
    ...overrides,
  };
}

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  slug: 'acme',
  role: 'owner' as 'owner' | 'admin' | 'member' | 'viewer',
  modules: ['kernel', 'meetings'] as string[],
  phase: 'idle' as 'idle' | 'starting' | 'recording' | 'paused' | 'uploading',
  meetingId: null as string | null,
  search: {} as { title?: string; projectId?: string; partyId?: string; dealId?: string; calendarEventId?: string; agendaId?: string },
  agendaEnabled: true,
  agendaEvents: [] as AgendaEvent[],
  agendaError: null as unknown,
  consentPolicy: 'standard' as 'standard' | 'strict',
  createError: null as unknown,
  agendaListCalls: 0,
  agendaLinkCalls: [] as Array<{ agendaId: string; meetingId: string }>,
  createCalls: [] as Array<Record<string, unknown>>,
  startCalls: [] as Array<Record<string, unknown>>,
  uploadCalls: [] as Array<{ meetingId: string; kind: string; file: File }>,
  navigateCalls: [] as Array<Record<string, unknown>>,
  aiCalls: 0,
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ slug: state.slug }),
    useSearch: () => state.search,
    useNavigate: () => (opts: Record<string, unknown>) => {
      state.navigateCalls.push(opts);
    },
    useRouter: () => undefined,
    Link: ({ children, to, params: _params, ...rest }: { children?: unknown; to?: string; params?: Record<string, string> }) =>
      h('a', { href: to, ...(rest as object) }, children as never),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules, aiEnabled: false }),
}));

vi.mock('../src/components/form-panel.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    FormPanel: (props: {
      testId?: string;
      onClose: () => void;
      onSubmit?: (event: FormEvent<HTMLFormElement>) => void;
      footer: ReactNode | ((requestClose: () => void) => ReactNode);
      children: ReactNode;
    }) =>
      h(
        'div',
        { 'data-testid': props.testId },
        h(
          'form',
          { onSubmit: props.onSubmit },
          props.children,
          typeof props.footer === 'function' ? props.footer(props.onClose) : props.footer,
        ),
      ),
  };
});

vi.mock('../src/lib/recording-controller.ts', () => {
  let cachedSnapshot = {
    phase: state.phase,
    error: null as string | null,
    busyId: null as string | null,
    withVideo: false,
    slug: state.slug as string | null,
    meetingId: state.meetingId,
    stream: null as MediaStream | null,
  };
  return {
    getRecorderSnapshot: () => {
      if (cachedSnapshot.phase !== state.phase || cachedSnapshot.meetingId !== state.meetingId || cachedSnapshot.slug !== state.slug) {
        cachedSnapshot = {
          phase: state.phase,
          error: null,
          busyId: null,
          withVideo: false,
          slug: state.slug,
          meetingId: state.meetingId,
          stream: null,
        };
      }
      return cachedSnapshot;
    },
    subscribeRecorder: () => () => undefined,
    recorderElapsedMs: () => 12_000,
    isOwnRecording: () => false,
    clearRecorderError: vi.fn(),
    startRecording: vi.fn(async (input: Record<string, unknown>) => {
      state.startCalls.push(input);
    }),
    pauseOrResume: vi.fn(),
    stop: vi.fn(),
    uploadRecording: vi.fn(),
  };
});

vi.mock('@ludy/meeting-recorder', async (importOriginal) => {
  const original = await importOriginal<typeof import('@ludy/meeting-recorder')>();
  return {
    ...original,
    createIndexedDbChunkStore: () => ({
      put: async () => undefined,
      append: async () => undefined,
      list: async () => [],
      chunks: async () => [],
      remove: async () => undefined,
    }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  state.queryClient = new QC({
    defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: async () => {
                if (route.startsWith('ai.')) state.aiCalls += 1;
                if (route === 'meetingPlatform.recordings') return [];
                if (route === 'meetings.consentPolicy.get') return { policy: state.consentPolicy };
                if (route === 'me.get') return { userId: 'u1' };
                if (route === 'org.get') {
                  return { id: `org-${state.slug}`, name: state.slug, slug: state.slug, role: state.role, permissions: [], members: [] };
                }
                if (route === 'meetings.agenda.list') {
                  state.agendaListCalls += 1;
                  if (state.agendaError) throw state.agendaError;
                  return { enabled: state.agendaEnabled, events: state.agendaEvents };
                }
                if (route === 'meetings.results.notesGet') {
                  return { meetingId: CREATED_MEETING, body: '', updatedAt: null };
                }
                if (route === 'meetings.series.openItems') {
                  return { inSeries: false, previous: null, items: [] };
                }
                if (route === 'meetings.brief.facts') {
                  return { empty: true, previous: null, decisions: [], items: [], customer: null, deals: [], supplier: null, receivable: null, sign: null };
                }
                if (route === 'meetings.brief.status') {
                  return { enabled: false, reason: 'off', estimate: null };
                }
                if (route === 'crm.contacts.meetingFacts') {
                  return { targetKind: 'meeting', targetId: CREATED_MEETING, wordsAllowed: true, contacts: [] };
                }
                return {};
              },
            };
          };
        }
        if (prop === 'queryKey' || prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input: Record<string, unknown>) => {
            const route = path.join('.');
            if (route === 'meetings.create') {
              state.createCalls.push(input);
              if (state.createError) {
                const err = state.createError;
                state.createError = null;
                throw err;
              }
              return { meetingId: CREATED_MEETING };
            }
            if (route === 'meetings.agenda.link') {
              state.agendaLinkCalls.push({
                agendaId: String(input.agendaId ?? ''),
                meetingId: String(input.meetingId ?? ''),
              });
              return {};
            }
            return {};
          };
        }
        return makeApi([...path, prop]);
      },
    });

  const apiProxy = makeApi([]);
  return {
    orpc: apiProxy,
    client: apiProxy,
    queryClient: state.queryClient,
    errorMessage: (error: unknown) => describeError(error, translator(), activeLocale()),
    uploadMeetingMedia: vi.fn(async (meetingId: string, kind: string, file: File) => {
      state.uploadCalls.push({ meetingId, kind, file });
    }),
    extractMeetingTranscriptDocx: vi.fn(),
    sendLiveChunk: vi.fn(),
    assembleLivePieces: vi.fn(),
  };
});

// Install scoped DOM before loading react-dom/client so React 19 binds handlers cleanly on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingRecordPage } = await import('../src/routes/meeting-record.tsx');
const { NewMeetingFormPanel } = await import('../src/routes/meetings.tsx');
const { setOrgModules } = await import('../src/lib/org-modules.ts');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function isCheckboxChecked(container: FakeDomNode, id: string): boolean {
  const root = container.querySelector(`#${id}`);
  if (!root) throw new Error(`Checkbox #${id} not found`);
  if (root.getAttribute('aria-checked') === 'true') return true;
  const input = root.tagName === 'INPUT' ? root : root.parentNode?.querySelectorAll('input').find((el) => el.type === 'checkbox');
  return Boolean(input?.checked);
}

function tickConsentCheckbox(container: FakeDomNode, id = 'record-consent-agreed'): void {
  const root = container.querySelector(`#${id}`);
  if (!root) throw new Error(`Checkbox #${id} not found`);
  const input = root.tagName === 'INPUT' ? root : root.parentNode?.querySelectorAll('input').find((el) => el.type === 'checkbox');
  if (!input) throw new Error(`Checkbox input for #${id} not found`);
  input.checked = true;
  input.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe('meeting-quick-title pure helpers (#9655)', () => {
  it('formats VI and EN quick meeting titles matching Desktop/Extension HH:mm DD/MM format', () => {
    const fixed = new Date(2026, 11, 17, 9, 5, 0);
    expect(formatMeetingQuickStamp(fixed)).toBe('09:05 17/12');
    expect(formatQuickMeetingTitle('vi', fixed)).toBe('Cuộc họp 09:05 17/12');
    expect(formatQuickMeetingTitle('vi-VN', fixed)).toBe('Cuộc họp 09:05 17/12');
    expect(formatQuickMeetingTitle('en', fixed)).toBe('Meeting 09:05 17/12');
    expect(formatQuickMeetingTitle('en-US', fixed)).toBe('Meeting 09:05 17/12');

    const midnight = new Date(2026, 0, 5, 0, 3, 0);
    expect(formatQuickMeetingTitle('vi', midnight)).toBe('Cuộc họp 00:03 05/01');
    expect(formatQuickMeetingTitle('en', midnight)).toBe('Meeting 00:03 05/01');

    const yearEnd = new Date(2026, 11, 31, 23, 59, 0);
    expect(formatQuickMeetingTitle('vi', yearEnd)).toBe('Cuộc họp 23:59 31/12');

    const invalidFallback = formatQuickMeetingTitle('vi', new Date('invalid'));
    expect(invalidFallback).toMatch(/^Cuộc họp \d{2}:\d{2} \d{2}\/\d{2}$/);
    expect(resolveQuickTitleLocale(undefined)).toBe('vi');
    expect(resolveQuickTitleLocale('EN_gb')).toBe('en');
  });

  it('clamps titles by Unicode code points without splitting surrogate pairs', () => {
    const emojis = '🎯'.repeat(205);
    const clamped = clampMeetingTitle(`  ${emojis}  `);
    expect(Array.from(clamped)).toHaveLength(200);
    expect(clampMeetingTitle('   ')).toBe('');
  });

  it('excludes already-recorded events, deduplicates IDs, sorts chronologically, and caps at 5', () => {
    const events: AgendaEvent[] = [
      makeEvent({ id: AGENDA_RECORDED, title: 'Đã ghi rồi', startsAt: '2026-12-17T08:00:00+07:00', meetingId: RECORDED_MEETING }),
      makeEvent({ id: AGENDA_6, title: 'Sự kiện 6', startsAt: '2026-12-17T16:00:00+07:00' }),
      makeEvent({ id: AGENDA_2, title: 'Sự kiện 2', startsAt: '2026-12-17T10:00:00+07:00' }),
      makeEvent({ id: AGENDA_1, title: '  Sự kiện 1  ', startsAt: '2026-12-17T09:00:00+07:00' }),
      makeEvent({ id: AGENDA_1.toUpperCase(), title: 'Bản trùng 1', startsAt: '2026-12-17T09:05:00+07:00' }),
      makeEvent({ id: AGENDA_4, title: 'Sự kiện 4', startsAt: '2026-12-17T13:00:00+07:00' }),
      makeEvent({ id: AGENDA_3, title: 'Sự kiện 3', startsAt: '2026-12-17T11:00:00+07:00' }),
      makeEvent({ id: AGENDA_5, title: 'Sự kiện 5', startsAt: '2026-12-17T14:00:00+07:00' }),
    ];

    const selected = selectUpcomingQuickPickEvents(events, MAX_UPCOMING_QUICK_PICK);
    expect(selected).toHaveLength(5);
    expect(selected.map((e) => e.id)).toEqual([AGENDA_1, AGENDA_2, AGENDA_3, AGENDA_4, AGENDA_5]);
    expect(selected[0]?.title).toBe('Sự kiện 1');
    expect(selected.some((e) => e.id === AGENDA_RECORDED)).toBe(false);
  });
});

describe('MeetingRecordPage & NewMeetingFormPanel quick-start parity (#9655)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.queryClient.clear();
    state.slug = 'acme';
    state.role = 'owner';
    state.modules = ['kernel', 'meetings'];
    setOrgModules(['kernel', 'meetings']);
    state.phase = 'idle';
    state.meetingId = null;
    state.search = {};
    state.agendaEnabled = true;
    state.agendaEvents = [];
    state.agendaError = null;
    state.consentPolicy = 'standard';
    state.createError = null;
    state.agendaListCalls = 0;
    state.agendaLinkCalls = [];
    state.createCalls = [];
    state.startCalls = [];
    state.uploadCalls = [];
    state.navigateCalls = [];
    state.aiCalls = 0;
    setActiveLocale('vi');
    vi.stubGlobal('MediaRecorder', class { static isTypeSupported = () => true; });
    vi.stubGlobal('navigator', {
      userAgent: '',
      platform: '',
      maxTouchPoints: 0,
      mediaDevices: { getUserMedia: vi.fn() },
    });
    vi.stubGlobal('indexedDB', {});
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
    setOrgModules(null);
    vi.unstubAllGlobals();
  });

  async function mountNode(node: ReactNode, locale: 'vi' | 'en' = 'vi'): Promise<{
    container: FakeDomNode;
    rerender: (next: ReactNode, nextLocale?: 'vi' | 'en') => Promise<void>;
  }> {
    const body = domHarness.installScopedDom();
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const wrap = (el: ReactNode, loc: 'vi' | 'en') => (
      <QueryClientProvider client={state.queryClient}>
        <IntlProvider locale={loc} timeZone="Asia/Ho_Chi_Minh" messages={catalog(loc)}>
          {el}
        </IntlProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(wrap(node, locale));
    });
    return {
      container,
      rerender: async (next: ReactNode, nextLocale: 'vi' | 'en' = locale) => {
        setActiveLocale(nextLocale);
        await act(async () => {
          root.render(wrap(next, nextLocale));
        });
      },
    };
  }

  it('fills VI and EN quick titles in one click on /meetings/record (1-click ready under standard, unchecked consent under strict)', async () => {
    const { container } = await mountNode(<MeetingRecordPage />, 'vi');
    const quickBtn = container.querySelector('[data-testid="record-quick-title"]');
    expect(quickBtn).not.toBeNull();
    expect(quickBtn!.textContent.trim()).toBe(viMessages.meetings.form.quickTitle);
    expect(quickBtn!.getAttribute('aria-label')).toBe(viMessages.meetings.form.quickTitleAria);
    expect(quickBtn!.className).toContain('max-md:min-h-11');
    expect(quickBtn!.className).toContain('pointer-coarse:min-h-11');

    await act(async () => {
      clickNode(quickBtn!);
    });

    const titleInput = container.querySelector('#record-title')!;
    expect(titleInput.value).toMatch(/^Cuộc họp \d{2}:\d{2} \d{2}\/\d{2}$/);
    expect(container.querySelector('#record-consent-agreed')).toBeNull();
    const startBtn = container.querySelectorAll('button').find((b) => b.textContent.trim() === viMessages.meetings.record.start)!;
    expect(startBtn.disabled).toBe(false);
    expect(state.aiCalls).toBe(0);

    await domHarness.teardownScopedDom();
    state.queryClient.clear();

    const enMounted = await mountNode(<MeetingRecordPage />, 'en');
    const enBtn = enMounted.container.querySelector('[data-testid="record-quick-title"]')!;
    expect(enBtn.textContent.trim()).toBe(en.meetings.form.quickTitle);
    await act(async () => {
      clickNode(enBtn);
    });
    expect(enMounted.container.querySelector('#record-title')!.value).toMatch(/^Meeting \d{2}:\d{2} \d{2}\/\d{2}$/);
    expect(enMounted.container.querySelector('#record-consent-agreed')).toBeNull();

    // Strict policy: quick title fills title while keeping the mandatory written-consent box unchecked.
    await domHarness.teardownScopedDom();
    state.queryClient.clear();
    state.consentPolicy = 'strict';
    const strictMounted = await mountNode(<MeetingRecordPage />, 'vi');
    await waitUntil(() => strictMounted.container.querySelector('#record-consent-agreed') !== null, 'strict consent rendered');
    await act(async () => {
      clickNode(strictMounted.container.querySelector('[data-testid="record-quick-title"]')!);
    });
    expect(isCheckboxChecked(strictMounted.container, 'record-consent-agreed')).toBe(false);
    const strictStartBtn = strictMounted.container
      .querySelectorAll('button')
      .find((b) => b.textContent.trim() === viMessages.meetings.record.start)!;
    expect(strictStartBtn.disabled).toBe(true);
  });

  it('fills VI and EN quick titles on NewMeetingFormPanel (1-click ready under standard; strict blocks until written consent)', async () => {
    const { container } = await mountNode(
      <NewMeetingFormPanel onClose={() => undefined} onCreated={() => undefined} />,
      'vi',
    );
    const quickBtn = container.querySelector('[data-testid="new-meeting-quick-title"]');
    expect(quickBtn).not.toBeNull();
    expect(quickBtn!.getAttribute('aria-label')).toBe(viMessages.meetings.form.quickTitleAria);
    expect(quickBtn!.className).toContain('max-md:min-h-11');
    expect(quickBtn!.className).toContain('pointer-coarse:min-h-11');

    await act(async () => {
      clickNode(quickBtn!);
    });
    expect(container.querySelector('#meeting-title')!.value).toMatch(/^Cuộc họp \d{2}:\d{2} \d{2}\/\d{2}$/);
    expect(container.querySelector('#consent-agreed')).toBeNull();
    const submitBtn = container.querySelector('button[type="submit"]');
    expect(submitBtn?.disabled).toBe(false);

    await domHarness.teardownScopedDom();
    state.queryClient.clear();

    const enMounted = await mountNode(
      <NewMeetingFormPanel onClose={() => undefined} onCreated={() => undefined} />,
      'en',
    );
    await act(async () => {
      clickNode(enMounted.container.querySelector('[data-testid="new-meeting-quick-title"]')!);
    });
    expect(enMounted.container.querySelector('#meeting-title')!.value).toMatch(/^Meeting \d{2}:\d{2} \d{2}\/\d{2}$/);
    expect(enMounted.container.querySelector('#consent-agreed')).toBeNull();
    expect(state.aiCalls).toBe(0);

    // Strict policy: quick title keeps consent unchecked and submit disabled until written consent is confirmed.
    await domHarness.teardownScopedDom();
    state.queryClient.clear();
    state.consentPolicy = 'strict';
    const strictMounted = await mountNode(
      <NewMeetingFormPanel onClose={() => undefined} onCreated={() => undefined} />,
      'vi',
    );
    await waitUntil(() => strictMounted.container.querySelector('#consent-agreed') !== null, 'strict consent box rendered');
    await act(async () => {
      clickNode(strictMounted.container.querySelector('[data-testid="new-meeting-quick-title"]')!);
    });
    expect(isCheckboxChecked(strictMounted.container, 'consent-agreed')).toBe(false);
    expect(strictMounted.container.querySelector('button[type="submit"]')?.disabled).toBe(true);
    await act(async () => {
      setSelectValue(strictMounted.container.querySelector('#consent-method')!, 'in_writing');
      tickConsentCheckbox(strictMounted.container, 'consent-agreed');
    });
    expect(strictMounted.container.querySelector('button[type="submit"]')?.disabled).toBe(false);
  });

  it('reveals strict consent box immediately after 422 CONSENT_METHOD_NOT_ALLOWED on NewMeetingFormPanel and /meetings/record upload (#9908)', async () => {
    const { container } = await mountNode(
      <NewMeetingFormPanel onClose={() => undefined} onCreated={() => undefined} />,
      'vi',
    );
    await act(async () => {
      clickNode(container.querySelector('[data-testid="new-meeting-quick-title"]')!);
    });
    expect(container.querySelector('#consent-agreed')).toBeNull();

    // Admin flips policy to strict mid-session; next submit gets 422 CONSENT_METHOD_NOT_ALLOWED.
    state.consentPolicy = 'strict';
    state.createError = Object.assign(new Error('written consent required'), { code: 'CONSENT_METHOD_NOT_ALLOWED', status: 422 });
    await act(async () => {
      container.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await Promise.resolve();
    });
    await waitUntil(() => container.querySelector('#consent-method') !== null, 'strict consent box revealed after 422');
    const strictOptions = container
      .querySelector('#consent-method')!
      .querySelectorAll('option')
      .map((o) => o.value);
    expect(strictOptions).toEqual(['', 'in_invite', 'in_writing', 'in_call_chat']);
    expect(isCheckboxChecked(container, 'consent-agreed')).toBe(false);
    expect(container.querySelector('button[type="submit"]')?.disabled).toBe(true);
    expect(state.createCalls[0]).toMatchObject({ consentMethod: 'told_at_start' });

    // Same fail-closed 422 refresh on /meetings/record file upload.
    await domHarness.teardownScopedDom();
    state.queryClient.clear();
    state.consentPolicy = 'standard';
    const rec = await mountNode(<MeetingRecordPage />, 'vi');
    await act(async () => {
      clickNode(rec.container.querySelector('[data-testid="record-quick-title"]')!);
      clickNode(rec.container.querySelector('[data-testid="record-mode-upload"]')!);
    });
    const fileInput = rec.container.querySelector('[data-testid="record-upload-audio"]')!;
    (fileInput as unknown as { files: File[] }).files = [new File(['bytes'], 'call.m4a', { type: 'audio/mp4' })];
    await act(async () => {
      fileInput.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    state.consentPolicy = 'strict';
    state.createError = Object.assign(new Error('written consent required'), { code: 'CONSENT_METHOD_NOT_ALLOWED', status: 422 });
    await act(async () => {
      clickNode(rec.container.querySelector('[data-testid="record-upload-submit"]')!);
      await Promise.resolve();
    });
    await waitUntil(() => rec.container.querySelector('#record-consent-method') !== null, 'strict consent revealed on record upload');
    expect(isCheckboxChecked(rec.container, 'record-consent-agreed')).toBe(false);
    expect(rec.container.querySelector('[data-testid="record-upload-submit"]')?.disabled).toBe(true);
  });

  it('renders up to 5 upcoming unrecorded calendar events when idle, binds title + agendaId, clears cleanly, and never auto-checks consent', async () => {
    state.agendaEvents = [
      makeEvent({ id: AGENDA_RECORDED, title: 'Họp đã ghi', startsAt: '2026-12-17T08:00:00+07:00', meetingId: RECORDED_MEETING }),
      makeEvent({ id: AGENDA_1, title: 'Họp giao ban sáng', startsAt: '2026-12-17T09:00:00+07:00', endsAt: '2026-12-17T09:30:00+07:00' }),
      makeEvent({ id: AGENDA_2, title: 'Demo khách Minh Khang', startsAt: '2026-12-17T10:30:00+07:00', endsAt: '2026-12-17T11:15:00+07:00' }),
      makeEvent({ id: AGENDA_3, title: 'Rà soát ngân sách', startsAt: '2026-12-17T13:00:00+07:00' }),
      makeEvent({ id: AGENDA_4, title: 'Chốt hợp đồng Q4', startsAt: '2026-12-17T14:00:00+07:00' }),
      makeEvent({ id: AGENDA_5, title: 'Trao đổi thiết kế', startsAt: '2026-12-17T15:00:00+07:00' }),
      makeEvent({ id: AGENDA_6, title: 'Sự kiện thứ 6 bị cắt', startsAt: '2026-12-17T16:00:00+07:00' }),
    ];

    const { container } = await mountNode(<MeetingRecordPage />, 'vi');

    await waitUntil(
      () => container.querySelector('[data-testid="record-upcoming-strip"]') !== null,
      'upcoming calendar quick-pick strip rendered',
    );

    // Excludes already-recorded event and caps at 5.
    expect(container.querySelector(`[data-testid="record-agenda-chip-${AGENDA_RECORDED}"]`)).toBeNull();
    expect(container.querySelector(`[data-testid="record-agenda-chip-${AGENDA_6}"]`)).toBeNull();
    for (const id of [AGENDA_1, AGENDA_2, AGENDA_3, AGENDA_4, AGENDA_5]) {
      const chip = container.querySelector(`[data-testid="record-agenda-chip-${id}"]`);
      expect(chip).not.toBeNull();
      expect(chip!.getAttribute('aria-pressed')).toBe('false');
      expect(chip!.className).toContain('max-md:min-h-11');
      expect(chip!.className).toContain('pointer-coarse:min-h-11');
    }

    // Clicking event 1 prefills title + binds agendaId with consent box hidden under default standard policy.
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="record-agenda-chip-${AGENDA_1}"]`)!);
    });
    expect(container.querySelector('#record-title')!.value).toBe('Họp giao ban sáng');
    expect(container.querySelector(`[data-testid="record-agenda-chip-${AGENDA_1}"]`)!.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="record-agenda-selected"]')).not.toBeNull();
    expect(container.querySelector('#record-consent-agreed')).toBeNull();

    // Quick-title overwrites title and clears agenda linkage cleanly (no stale badge mismatch).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="record-quick-title"]')!);
    });
    expect(container.querySelector('#record-title')!.value).toMatch(/^Cuộc họp \d{2}:\d{2} \d{2}\/\d{2}$/);
    expect(container.querySelector('[data-testid="record-agenda-selected"]')).toBeNull();
    expect(container.querySelector(`[data-testid="record-agenda-chip-${AGENDA_1}"]`)!.getAttribute('aria-pressed')).toBe('false');

    // Selecting event 2 then clicking Clear resets selection and unmodified title.
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="record-agenda-chip-${AGENDA_2}"]`)!);
    });
    expect(container.querySelector('#record-title')!.value).toBe('Demo khách Minh Khang');
    await act(async () => {
      clickNode(container.querySelector('[data-testid="record-agenda-clear"]')!);
    });
    expect(container.querySelector('[data-testid="record-agenda-selected"]')).toBeNull();
    expect(container.querySelector('#record-title')!.value).toBe('');

    // Selecting event 2 then manually clearing input to empty clears agenda badge cleanly.
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="record-agenda-chip-${AGENDA_2}"]`)!);
    });
    expect(container.querySelector('[data-testid="record-agenda-selected"]')).not.toBeNull();
    await act(async () => {
      typeInput(container.querySelector('#record-title')!, '');
    });
    expect(container.querySelector('[data-testid="record-agenda-selected"]')).toBeNull();

    // Selecting event 2 enables 1-click Start recording passing told_at_start + agendaId matching ?agendaId= semantics.
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="record-agenda-chip-${AGENDA_2}"]`)!);
    });
    const startBtn = container.querySelectorAll('button').find((b) => b.textContent.trim() === viMessages.meetings.record.start)!;
    expect(startBtn.disabled).toBe(false);
    await act(async () => {
      clickNode(startBtn);
      await Promise.resolve();
    });
    expect(state.startCalls).toHaveLength(1);
    expect(state.startCalls[0]).toMatchObject({
      title: 'Demo khách Minh Khang',
      consentMethod: 'told_at_start',
      prefill: expect.objectContaining({ agendaId: AGENDA_2 }),
    });

    // Upload mode also links the quick-picked agendaId on submit.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="record-mode-upload"]')!);
    });
    const fileInput = container.querySelector('[data-testid="record-upload-audio"]')!;
    (fileInput as unknown as { files: File[] }).files = [new File(['bytes'], 'call.m4a', { type: 'audio/mp4' })];
    await act(async () => {
      fileInput.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="record-upload-submit"]')!);
      await Promise.resolve();
    });
    await waitUntil(() => state.agendaLinkCalls.length === 1, 'agenda linked on upload');
    expect(state.agendaLinkCalls[0]).toEqual({ agendaId: AGENDA_2, meetingId: CREATED_MEETING });
    expect(state.aiCalls).toBe(0);
  });

  it('hides quick-title and upcoming quick-pick strip while recording is active', async () => {
    state.phase = 'recording';
    state.meetingId = CREATED_MEETING;
    state.agendaEvents = [makeEvent({ id: AGENDA_1, title: 'Họp sắp tới' })];

    const { container } = await mountNode(<MeetingRecordPage />, 'vi');
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    });

    expect(container.querySelector('[data-testid="record-quick-title"]')).toBeNull();
    expect(container.querySelector('[data-testid="record-upcoming-strip"]')).toBeNull();
    expect(state.agendaListCalls).toBe(0);
  });

  it('skips quick-pick strip cleanly when calendar is off, user is viewer, URL ?agendaId= is locked, or query errors', async () => {
    // 1. Calendar off -> graceful empty state with zero error banners.
    state.agendaEnabled = false;
    state.agendaEvents = [];
    const calOff = await mountNode(<MeetingRecordPage />, 'vi');
    await waitUntil(() => state.agendaListCalls === 1, 'agenda query settled while calendar off');
    expect(calOff.container.querySelector('[data-testid="record-upcoming-strip"]')).toBeNull();
    expect(calOff.container.querySelector('[role="alert"]')).toBeNull();
    await domHarness.teardownScopedDom();
    state.queryClient.clear();

    // 2. Viewer role -> does not even call meetings.agenda.list.
    state.agendaListCalls = 0;
    state.agendaEnabled = true;
    state.agendaEvents = [makeEvent({ id: AGENDA_1, title: 'Private event' })];
    state.role = 'viewer';
    const viewer = await mountNode(<MeetingRecordPage />, 'vi');
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 15));
    });
    expect(state.agendaListCalls).toBe(0);
    expect(viewer.container.querySelector('[data-testid="record-upcoming-strip"]')).toBeNull();
    await domHarness.teardownScopedDom();
    state.queryClient.clear();

    // 3. URL ?agendaId= locked -> skips meetings.agenda.list and hides strip.
    state.role = 'owner';
    state.agendaListCalls = 0;
    state.search = { agendaId: AGENDA_1, title: 'Đã khóa từ lịch' };
    const locked = await mountNode(<MeetingRecordPage />, 'vi');
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 15));
    });
    expect(state.agendaListCalls).toBe(0);
    expect(locked.container.querySelector('[data-testid="record-upcoming-strip"]')).toBeNull();
    expect(locked.container.querySelector('#record-title')!.value).toBe('Đã khóa từ lịch');
    await domHarness.teardownScopedDom();
    state.queryClient.clear();

    // 4. Query failure -> silent empty state (no noisy error banner).
    state.search = {};
    state.agendaError = new Error('Calendar service unavailable');
    const errored = await mountNode(<MeetingRecordPage />, 'vi');
    await waitUntil(() => state.agendaListCalls === 1, 'agenda error settled');
    expect(errored.container.querySelector('[data-testid="record-upcoming-strip"]')).toBeNull();
    expect(errored.container.textContent).not.toContain('Calendar service unavailable');
  });

  it('resets local quick-pick state cleanly on org navigation', async () => {
    state.agendaEvents = [makeEvent({ id: AGENDA_1, title: 'Họp Org A' })];
    const { container, rerender } = await mountNode(<MeetingRecordPage />, 'vi');
    await waitUntil(
      () => container.querySelector(`[data-testid="record-agenda-chip-${AGENDA_1}"]`) !== null,
      'org A chip loaded',
    );
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="record-agenda-chip-${AGENDA_1}"]`)!);
    });
    expect(container.querySelector('[data-testid="record-agenda-selected"]')).not.toBeNull();
    expect(container.querySelector('#record-title')!.value).toBe('Họp Org A');

    // Navigate to another org -> local prefill state resets cleanly.
    state.slug = 'beta-org';
    state.agendaEvents = [];
    state.queryClient.clear();
    await rerender(<MeetingRecordPage />, 'vi');

    expect(container.querySelector('[data-testid="record-agenda-selected"]')).toBeNull();
    expect(container.querySelector('#record-title')!.value).toBe('');
  });

  it('handles untitled calendar events and invalid timestamps safely without showing Invalid Date', async () => {
    state.agendaEvents = [
      makeEvent({ id: AGENDA_1, title: '   ', startsAt: 'not-a-date', endsAt: 'also-invalid' }),
    ];
    const { container } = await mountNode(<MeetingRecordPage />, 'vi');
    await waitUntil(
      () => container.querySelector(`[data-testid="record-agenda-chip-${AGENDA_1}"]`) !== null,
      'untitled chip rendered',
    );
    const chip = container.querySelector(`[data-testid="record-agenda-chip-${AGENDA_1}"]`)!;
    expect(chip.textContent).toContain(viMessages.meetings.agenda.untitled);
    expect(chip.textContent).not.toContain('Invalid Date');
    expect(chip.getAttribute('aria-label')).toBe(viMessages.meetings.agenda.untitled);

    await act(async () => {
      clickNode(chip);
    });
    expect(container.querySelector('#record-title')!.value).toBe(viMessages.meetings.agenda.untitled);
    expect(container.querySelector('#record-consent-agreed')).toBeNull();
  });

  it('keeps new bilingual VI/EN copy concise, WCAG 2.5.3 Label-in-Name compliant, and free of em dashes', () => {
    expect(viMessages.meetings.form.quickTitleAria.toLowerCase()).toContain(
      viMessages.meetings.form.quickTitle.toLowerCase(),
    );
    expect(en.meetings.form.quickTitleAria.toLowerCase()).toContain(
      en.meetings.form.quickTitle.toLowerCase(),
    );
    const strings = [
      viMessages.meetings.form.quickTitle,
      viMessages.meetings.form.quickTitleAria,
      en.meetings.form.quickTitle,
      en.meetings.form.quickTitleAria,
      ...Object.values(viMessages.meetings.record.quickPick),
      ...Object.values(en.meetings.record.quickPick),
    ];
    for (const s of strings) {
      expect(s.length).toBeLessThanOrEqual(75);
      expect(s).not.toContain('—');
    }
  });
});
