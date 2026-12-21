// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regressions for MeetingHrAttachPanel (#10683):
// - Org-scoped & permission-scoped context fencing (orgId, role, canAttach / hasPublished / visibility)
// - Snapshotted attach mutation variables & synchronous double-submit locks (attach, repeat, detach, copy)
// - Scoped cache invalidation gated by mount/org/context epoch
// - Recoverable linksQuery.error alert + >=44px retry button & stale error/confirmRepeat cleanup
// - Vietnamese NFC normalization & invisible-char PDPL consentSubjectName validation (AI-off safe)
// - Accessibility: useId() section aria-labelledby, persistent role="status", aria-live="polite", >=44px targets
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, cloneElement, createElement as h, useState, type ReactElement, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  MeetingsAttachHrInput,
  MeetingsAttachHrResult,
  MeetingsDetachHrInput,
  MeetingsDetachHrResult,
  MeetingsHrLinksResult,
} from '@ludy/kernel-contract';
import { HR_MINUTES_COPY_NOTICE } from '@ludy/meeting-recorder';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_A = '01900000-0000-7000-8000-000000001101';
const MEETING_B = '01900000-0000-7000-8000-000000001102';
const ORG_A = '01900000-0000-7000-8000-000000002101';
const ORG_B = '01900000-0000-7000-8000-000000002102';
const CAND_1 = '01900000-0000-7000-8000-000000003101';
const CAND_2 = '01900000-0000-7000-8000-000000003102';
const EMP_1 = '01900000-0000-7000-8000-000000003201';
const LINK_1 = '01900000-0000-7000-8000-000000004101';
const COPY_1 = '01900000-0000-7000-8000-000000005101';

const mockState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['kernel', 'meetings', 'hr'] as string[],
  toasts: [] as Array<{ message: string; tone?: string }>,
  listCalls: [] as Array<{ meetingId: string }>,
  listHandler: null as null | ((input: { meetingId: string }) => Promise<MeetingsHrLinksResult>),
  attachCalls: [] as MeetingsAttachHrInput[],
  attachHandler: null as null | ((input: MeetingsAttachHrInput) => Promise<MeetingsAttachHrResult>),
  detachCalls: [] as MeetingsDetachHrInput[],
  detachHandler: null as null | ((input: MeetingsDetachHrInput) => Promise<MeetingsDetachHrResult>),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => mockState.modules,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone?: string) => {
    mockState.toasts.push({ message, ...(tone ? { tone } : {}) });
  },
}));

vi.mock('../src/components/confirm-dialog.tsx', () => ({
  ConfirmDialog: ({
    render,
    children,
    disabled,
    open,
    onOpenChange,
    confirm,
    onConfirm,
  }: {
    render?: ReactElement<Record<string, unknown>>;
    children?: ReactNode;
    disabled?: boolean;
    open?: boolean;
    onOpenChange?: (next: boolean) => void;
    confirm: string;
    onConfirm: () => void;
  }) => {
    const [localOpen, setLocalOpen] = useState(false);
    const isOpen = open ?? localOpen;
    const setOpen = (next: boolean) => {
      if (onOpenChange) onOpenChange(next);
      else setLocalOpen(next);
    };
    return h(
      'div',
      { 'data-testid': 'mock-confirm-wrapper' },
      render
        ? cloneElement(
            render,
            {
              disabled: Boolean(disabled || (render.props as { disabled?: boolean }).disabled),
              onClick: () => {
                if (!disabled) setOpen(true);
              },
            },
            children,
          )
        : null,
      isOpen
        ? h(
            'div',
            { role: 'dialog', 'data-testid': 'mock-confirm-dialog' },
            h(
              'button',
              {
                type: 'button',
                'data-testid': 'mock-confirm-accept',
                onClick: () => {
                  onConfirm();
                  setOpen(false);
                },
              },
              confirm,
            ),
          )
        : null,
    );
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  mockState.client = qc;

  const keyFor = (path: string[], opts?: { input?: unknown }) =>
    opts && 'input' in opts ? [...path, { input: opts.input }] : path;

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            return {
              queryKey: keyFor(path, opts),
              queryFn: async () => {
                if (route === 'meetings.minutesHr.list') {
                  const input = (opts?.input ?? { meetingId: MEETING_A }) as { meetingId: string };
                  mockState.listCalls.push(input);
                  if (mockState.listHandler) return mockState.listHandler(input);
                  return { enabled: true, legalSignOffReady: true, items: [] };
                }
                if (route === 'hr.recruiting.candidates.list' || route === 'hr.payroll.employees.list') {
                  return [];
                }
                return Promise.reject(new Error(`unexpected query: ${route}`));
              },
            };
          };
        }
        if (prop === 'queryKey') {
          return (opts?: { input?: unknown }) => keyFor(path, opts);
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => keyFor(path, opts);
        }
        if (prop === 'call') {
          return async (input: unknown) => {
            const route = path.join('.');
            if (route === 'meetings.minutesHr.attach') {
              const payload = input as MeetingsAttachHrInput;
              mockState.attachCalls.push(payload);
              if (mockState.attachHandler) return mockState.attachHandler(payload);
              return {
                copyId: COPY_1,
                linkId: LINK_1,
                meetingId: payload.meetingId,
                kind: payload.kind,
                targetId: payload.targetId,
                minutesKey: 'a'.repeat(64),
                replaced: Boolean(payload.confirmRepeat),
              } satisfies MeetingsAttachHrResult;
            }
            if (route === 'meetings.minutesHr.detach') {
              const payload = input as MeetingsDetachHrInput;
              mockState.detachCalls.push(payload);
              if (mockState.detachHandler) return mockState.detachHandler(payload);
              return {
                meetingId: payload.meetingId,
                copyId: payload.copyId,
                detached: true,
              } satisfies MeetingsDetachHrResult;
            }
            throw new Error(`unexpected rpc call: ${route}`);
          };
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    queryClient: qc,
    errorMessage: (error: unknown) => {
      if (error instanceof Error) return error.message;
      if (error && typeof error === 'object' && 'message' in error) {
        return String((error as { message?: unknown }).message);
      }
      return String(error);
    },
    takeOrgLeftNotice: () => null,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingHrAttachPanel, sanitizePdplSubjectName } = await import('../src/components/meeting-hr-attach.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setInputValue(node: FakeDomNode | null | undefined, nextValue: string): void {
  if (!node) throw new Error('Expected input node to update');
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode | null | undefined, nextValue: string): void {
  if (!node) throw new Error('Expected select node to update');
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function setCheckboxChecked(node: FakeDomNode | null | undefined, checked: boolean): void {
  if (!node) throw new Error('Expected checkbox node to update');
  node.checked = checked;
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeCodedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

const CANDIDATES = [
  { id: CAND_1, displayName: 'Nguyễn Thị Mai', openingTitle: 'Kế toán trưởng', erasedAt: null },
  { id: CAND_2, displayName: 'Đặng Quốc Bảo', openingTitle: 'Kỹ sư', erasedAt: null },
];

const EMPLOYEES = [
  { id: EMP_1, displayName: 'Trần Minh Quang', jobTitle: 'Trưởng nhóm' },
];

function seedBaseQueries(opts: {
  orgId?: string;
  role?: 'owner' | 'admin' | 'member' | 'viewer';
  meetingId?: string;
  links?: MeetingsHrLinksResult;
} = {}) {
  const orgId = opts.orgId ?? ORG_A;
  const role = opts.role ?? 'owner';
  const meetingId = opts.meetingId ?? MEETING_A;
  const links = opts.links ?? {
    enabled: true,
    legalSignOffReady: true,
    items: [{ id: LINK_1, copyId: COPY_1, createdAt: '2026-12-18T08:00:00.000Z' }],
  };
  mockState.client.setQueryData(['org', 'get'], { orgId, role });
  mockState.client.setQueryData(['meetings', 'minutesHr', 'list', { input: { meetingId } }], links);
  mockState.client.setQueryData(['hr', 'recruiting', 'candidates', 'list', { input: {} }], CANDIDATES);
  mockState.client.setQueryData(['hr', 'payroll', 'employees', 'list', { input: {} }], EMPLOYEES);
}

describe('sanitizePdplSubjectName (#10683)', () => {
  it('strips invisible format, bidi, control, Unicode tag, and lone surrogate chars', () => {
    expect(sanitizePdplSubjectName('')).toBe('');
    expect(sanitizePdplSubjectName('   \t\n\r\u00A0\u3000  ')).toBe('');
    expect(sanitizePdplSubjectName('\u200B')).toBe('');
    expect(sanitizePdplSubjectName('\u200B\u200C\u200D\u2060\uFEFF')).toBe('');
    expect(sanitizePdplSubjectName('\u202E\u202A\u2066\u2069')).toBe('');
    expect(sanitizePdplSubjectName('\u{E0001}\u{E0041}\u{E007F}')).toBe('');
    expect(sanitizePdplSubjectName('\u0000\u0007\u001B\u007F\u009F')).toBe('');
    expect(sanitizePdplSubjectName('\uD800')).toBe('');
    expect(sanitizePdplSubjectName('\uDC00')).toBe('');
    expect(sanitizePdplSubjectName('\uD83D \uDFFF')).toBe('');
    expect(sanitizePdplSubjectName(' \u200B \u202E \uD800 \u0000 ')).toBe('');
  });

  it('normalizes Vietnamese NFD to NFC, preserves valid surrogate pairs, and collapses whitespace runs cleanly', () => {
    const nfc = 'Nguyễn Thị Ánh Đặng'.normalize('NFC');
    const nfd = nfc.normalize('NFD');
    expect(nfd).not.toBe(nfc);
    expect(sanitizePdplSubjectName(nfd)).toBe(nfc);
    expect(sanitizePdplSubjectName('Nguyễn 💼 Mai')).toBe('Nguyễn 💼 Mai');
    expect(
      sanitizePdplSubjectName(`  \u200B${'Nguyễn'.normalize('NFD')}\t\n  ${'Văn'.normalize('NFD')}\u202E  \u0000${'Ánh'.normalize('NFD')}\uD800  `),
    ).toBe('Nguyễn Văn Ánh'.normalize('NFC'));
  });
});

describe('MeetingHrAttachPanel hardening regressions (#10683)', () => {
  const domHarness = createScopedDomHarness(() => {
    mockState.client.clear();
    mockState.modules = ['kernel', 'meetings', 'hr'];
    mockState.toasts.length = 0;
    mockState.listCalls.length = 0;
    mockState.listHandler = null;
    mockState.attachCalls.length = 0;
    mockState.attachHandler = null;
    mockState.detachCalls.length = 0;
    mockState.detachHandler = null;
  });
  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    vi.useRealTimers();
    setActiveLocale('en');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    vi.useRealTimers();
    setActiveLocale('vi');
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  function stubClipboard(writeText: (value: string) => Promise<void>) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });
  }

  function mount(locale: 'en' | 'vi' = 'en') {
    const body = domHarness.installScopedDom();
    setActiveLocale(locale);
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      container,
      render: async (node: ReactNode) => {
        await act(async () => {
          root.render(
            <StrictMode>
              <QueryClientProvider client={mockState.client}>
                <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
                  {node}
                </IntlProvider>
              </QueryClientProvider>
            </StrictMode>,
          );
          await flushMicrotasks();
        });
      },
    };
  }

  it('fences orgId switches, role drops, and canAttach transitions; drops stale attach/detach/copy callbacks without invalidating new org cache', async () => {
    const attachDeferred = createDeferred<MeetingsAttachHrResult>();
    const copyDeferred = createDeferred<void>();
    stubClipboard(vi.fn(() => copyDeferred.promise));
    mockState.attachHandler = () => attachDeferred.promise;

    seedBaseQueries({ orgId: ORG_A, role: 'owner' });
    const invalidateSpy = vi.spyOn(mockState.client, 'invalidateQueries');

    const view = mount('en');
    await view.render(
      <MeetingHrAttachPanel meetingId={MEETING_A} visibility="attendees" language="vi" isRecorder hasPublished />,
    );

    // Open form, fill target/subject/consent, start copy + attach in Org A.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="meeting-hr-attach-open"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      setSelectValue(view.container.querySelector('[data-testid="meeting-hr-attach-target"]'), CAND_1);
      setInputValue(view.container.querySelector('[data-testid="meeting-hr-attach-subject"]'), 'Nguyễn Thị Mai');
      setCheckboxChecked(view.container.querySelector('[data-testid="meeting-hr-attach-confirm-checkbox"]'), true);
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="meeting-hr-attach-copy-notice"]'));
      clickNode(view.container.querySelector('[data-testid="meeting-hr-attach-submit"]'));
      await flushMicrotasks();
    });
    expect(mockState.attachCalls).toHaveLength(1);

    // Switch orgId to Org B while Org A attach and copy are still in flight.
    await act(async () => {
      mockState.client.setQueryData(['org', 'get'], { orgId: ORG_B, role: 'owner' });
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="meeting-hr-attach-form"]')).toBeNull();

    // Settling Org A's in-flight attach and copy after switching to Org B must NOT invalidate cache or toast.
    await act(async () => {
      attachDeferred.resolve({
        copyId: COPY_1,
        linkId: LINK_1,
        meetingId: MEETING_A,
        kind: 'interview',
        targetId: CAND_1,
        minutesKey: 'a'.repeat(64),
        replaced: false,
      });
      copyDeferred.resolve();
      await flushMicrotasks();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(mockState.toasts).toEqual([]);

    // Reopen form in Org B: inputs, consent, and copy status are cleanly reset.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="meeting-hr-attach-open"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="meeting-hr-attach-target"]')?.value).toBe('');
    expect(view.container.querySelector('[data-testid="meeting-hr-attach-subject"]')?.value).toBe('');
    expect(view.container.querySelector('[data-testid="meeting-hr-attach-confirm-checkbox"]')?.checked).toBe(false);
    expect(view.container.querySelector('[data-testid="meeting-hr-attach-copy-status"]')?.textContent).toBe('');

    // Start detach in Org B, then drop role from owner to viewer -> panel hides and stale detach is fenced.
    const detachDeferred = createDeferred<MeetingsDetachHrResult>();
    mockState.detachHandler = () => detachDeferred.promise;
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="meeting-hr-attach-detach"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="mock-confirm-accept"]'));
      await flushMicrotasks();
    });
    expect(mockState.detachCalls).toHaveLength(1);

    await act(async () => {
      mockState.client.setQueryData(['org', 'get'], { orgId: ORG_B, role: 'viewer' });
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="meeting-hr-attach-form"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="meeting-hr-attach-open"]')).toBeNull();

    // Same-org role drop still invalidates the committed server write in Org B so no ghost row remains,
    // while fencing the stale toast and UI state updates.
    await act(async () => {
      detachDeferred.resolve({ meetingId: MEETING_A, copyId: COPY_1, detached: true });
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'minutesHr', 'list', { input: { meetingId: MEETING_A } }],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['hr', 'minutesCopy'],
    });
    expect(mockState.toasts).toEqual([]);

    // Restore owner role, open form, check confirmed, trigger confirmRepeat, then flip hasPublished -> false -> true.
    mockState.attachHandler = () => Promise.reject(makeCodedError('HR_MINUTES_ALREADY_ATTACHED', 'Already attached'));
    await act(async () => {
      mockState.client.setQueryData(['org', 'get'], { orgId: ORG_B, role: 'owner' });
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="meeting-hr-attach-open"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      setSelectValue(view.container.querySelector('[data-testid="meeting-hr-attach-target"]'), CAND_1);
      setCheckboxChecked(view.container.querySelector('[data-testid="meeting-hr-attach-confirm-checkbox"]'), true);
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="meeting-hr-attach-submit"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="meeting-hr-attach-repeat-alert"]')).not.toBeNull();

    // Flip hasPublished to false -> form closes immediately and clears confirmed + confirmRepeat.
    await view.render(
      <MeetingHrAttachPanel meetingId={MEETING_A} visibility="attendees" language="vi" isRecorder hasPublished={false} />,
    );
    expect(view.container.querySelector('[data-testid="meeting-hr-attach-form"]')).toBeNull();

    // Flip hasPublished back to true -> form stays closed, and opening it shows cleared confirmed & repeat state.
    await view.render(
      <MeetingHrAttachPanel meetingId={MEETING_A} visibility="attendees" language="vi" isRecorder hasPublished />,
    );
    expect(view.container.querySelector('[data-testid="meeting-hr-attach-form"]')).toBeNull();
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="meeting-hr-attach-open"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="meeting-hr-attach-confirm-checkbox"]')?.checked).toBe(false);
    expect(view.container.querySelector('[data-testid="meeting-hr-attach-repeat-alert"]')).toBeNull();

    // Unmounting while a same-org detach is in flight (e.g. navigating to an HR record screen)
    // still invalidates caches for Org B without firing a stale toast.
    await act(async () => {
      mockState.client.setQueryData(['meetings', 'minutesHr', 'list', { input: { meetingId: MEETING_A } }], {
        enabled: true,
        legalSignOffReady: true,
        items: [{ id: LINK_1, copyId: COPY_1, createdAt: '2026-12-18T08:00:00.000Z' }],
      });
      await flushMicrotasks();
    });
    const unmountDetach = createDeferred<MeetingsDetachHrResult>();
    mockState.detachHandler = () => unmountDetach.promise;
    invalidateSpy.mockClear();
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="meeting-hr-attach-detach"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="mock-confirm-accept"]'));
      await flushMicrotasks();
    });
    await view.render(null);
    await act(async () => {
      unmountDetach.resolve({ meetingId: MEETING_A, copyId: COPY_1, detached: true });
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'minutesHr', 'list', { input: { meetingId: MEETING_A } }],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['hr', 'minutesCopy'],
    });
    expect(mockState.toasts).toEqual([]);
  });

  it('snapshots mutation variables, synchronously locks rapid double-clicks on attach/repeat/detach/copy, scopes cache invalidation, and resets copy state on noticeLang switch', async () => {
    vi.useFakeTimers();
    const copyDeferred1 = createDeferred<void>();
    const copyDeferred2 = createDeferred<void>();
    let copyIdx = 0;
    const writeText = vi.fn(() => {
      copyIdx += 1;
      return copyIdx === 1 ? copyDeferred1.promise : copyDeferred2.promise;
    });
    stubClipboard(writeText);

    const firstAttach = createDeferred<MeetingsAttachHrResult>();
    const repeatAttach = createDeferred<MeetingsAttachHrResult>();
    let attachAttempt = 0;
    mockState.attachHandler = () => {
      attachAttempt += 1;
      return attachAttempt === 1 ? firstAttach.promise : repeatAttach.promise;
    };

    const detachDeferred = createDeferred<MeetingsDetachHrResult>();
    mockState.detachHandler = () => detachDeferred.promise;
    mockState.listHandler = async (input) => ({
      enabled: true,
      legalSignOffReady: true,
      items:
        input.meetingId === MEETING_A
          ? [{ id: LINK_1, copyId: COPY_1, createdAt: '2026-12-18T08:00:00.000Z' }]
          : [],
    });

    seedBaseQueries({ orgId: ORG_A, role: 'owner', meetingId: MEETING_A });
    // Seed a second meeting in cache to prove invalidation is scoped to MEETING_A only.
    mockState.client.setQueryData(['meetings', 'minutesHr', 'list', { input: { meetingId: MEETING_B } }], {
      enabled: true,
      legalSignOffReady: true,
      items: [],
    });
    const invalidateSpy = vi.spyOn(mockState.client, 'invalidateQueries');

    const view = mount('en');
    await view.render(
      <MeetingHrAttachPanel meetingId={MEETING_A} visibility="attendees" language="vi" isRecorder hasPublished />,
    );

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="meeting-hr-attach-open"]'));
      await flushMicrotasks();
    });

    // Synchronous double-click on Copy Notice fires strictly 1 clipboard write.
    const copyBtn = view.container.querySelector('[data-testid="meeting-hr-attach-copy-notice"]')!;
    await act(async () => {
      clickNode(copyBtn);
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(HR_MINUTES_COPY_NOTICE.text.vi);

    await act(async () => {
      copyDeferred1.resolve();
      await flushMicrotasks();
    });
    const copyStatus = () => view.container.querySelector('[data-testid="meeting-hr-attach-copy-status"]')!;
    expect(copyStatus().textContent).toBe(en.meetings.hrAttach.workbench.copiedNotice);
    expect(copyStatus().className).not.toContain('sr-only');

    // Switching noticeLang immediately resets copyState to idle (sr-only) and cancels pending copy timer.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="meeting-hr-attach-notice-lang"]'));
      await flushMicrotasks();
    });
    expect(copyStatus().textContent).toBe('');
    expect(copyStatus().className).toContain('sr-only');
    expect(view.container.querySelector('[data-testid="meeting-hr-attach-notice-text"]')?.textContent).toBe(
      HR_MINUTES_COPY_NOTICE.text.en,
    );

    // Copying again after noticeLang switch uses the EN text and is unaffected by the cancelled first timer.
    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenLastCalledWith(HR_MINUTES_COPY_NOTICE.text.en);
    await act(async () => {
      copyDeferred2.resolve();
      await flushMicrotasks();
    });
    expect(copyStatus().textContent).toBe(en.meetings.hrAttach.workbench.copiedNotice);
    await act(async () => {
      vi.advanceTimersByTime(2499);
      await flushMicrotasks();
    });
    expect(copyStatus().textContent).toBe(en.meetings.hrAttach.workbench.copiedNotice);
    await act(async () => {
      vi.advanceTimersByTime(1);
      await flushMicrotasks();
    });
    expect(copyStatus().textContent).toBe('');
    expect(copyStatus().className).toContain('sr-only');

    // Fill form and synchronously double-click Submit -> strictly 1 attach RPC with snapshotted variables.
    await act(async () => {
      setSelectValue(view.container.querySelector('[data-testid="meeting-hr-attach-kind"]'), 'one_on_one');
      await flushMicrotasks();
    });
    await act(async () => {
      setSelectValue(view.container.querySelector('[data-testid="meeting-hr-attach-target"]'), EMP_1);
      setSelectValue(view.container.querySelector('[data-testid="meeting-hr-attach-method"]'), 'in_writing');
      setCheckboxChecked(view.container.querySelector('[data-testid="meeting-hr-attach-confirm-checkbox"]'), true);
      await flushMicrotasks();
    });
    const submitBtn = view.container.querySelector('[data-testid="meeting-hr-attach-submit"]')!;
    await act(async () => {
      clickNode(submitBtn);
      clickNode(submitBtn);
      await flushMicrotasks();
    });
    expect(mockState.attachCalls).toHaveLength(1);
    expect(mockState.attachCalls[0]).toEqual({
      meetingId: MEETING_A,
      kind: 'one_on_one',
      targetId: EMP_1,
      consentMethod: 'in_writing',
      consentNoticeVersion: HR_MINUTES_COPY_NOTICE.version,
      consentSubjectName: 'Trần Minh Quang',
      confirmed: true,
    });

    // Reject first attach with HR_MINUTES_ALREADY_ATTACHED -> confirmRepeat prompt appears.
    await act(async () => {
      firstAttach.reject(makeCodedError('HR_MINUTES_ALREADY_ATTACHED', 'Already attached'));
      await flushMicrotasks();
    });
    const repeatBtn = view.container.querySelector('[data-testid="meeting-hr-attach-repeat-confirm"]')!;
    expect(repeatBtn).not.toBeNull();

    // Synchronous double-click on Confirm Repeat -> strictly 1 repeat RPC with confirmRepeat: true.
    await act(async () => {
      clickNode(repeatBtn);
      clickNode(repeatBtn);
      await flushMicrotasks();
    });
    expect(mockState.attachCalls).toHaveLength(2);
    expect(mockState.attachCalls[1]?.confirmRepeat).toBe(true);

    // Resolve repeat attach -> scoped invalidation on MEETING_A only (not global minutesHr key).
    await act(async () => {
      repeatAttach.resolve({
        copyId: COPY_1,
        linkId: LINK_1,
        meetingId: MEETING_A,
        kind: 'one_on_one',
        targetId: EMP_1,
        minutesKey: 'b'.repeat(64),
        replaced: true,
      });
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'minutesHr', 'list', { input: { meetingId: MEETING_A } }],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['hr', 'minutesCopy'],
    });
    expect(invalidateSpy).not.toHaveBeenCalledWith({
      queryKey: ['meetings', 'minutesHr'],
    });
    expect(mockState.toasts).toContainEqual({ message: en.meetings.hrAttach.replacedToast, tone: 'success' });

    // Synchronous double-click on Detach confirm fires strictly 1 detach RPC and scopes invalidation to MEETING_A.
    invalidateSpy.mockClear();
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="meeting-hr-attach-detach"]'));
      await flushMicrotasks();
    });
    const acceptDetach = view.container.querySelector('[data-testid="mock-confirm-accept"]')!;
    await act(async () => {
      clickNode(acceptDetach);
      clickNode(acceptDetach);
      await flushMicrotasks();
    });
    expect(mockState.detachCalls).toHaveLength(1);

    await act(async () => {
      detachDeferred.resolve({ meetingId: MEETING_A, copyId: COPY_1, detached: true });
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'minutesHr', 'list', { input: { meetingId: MEETING_A } }],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['hr', 'minutesCopy'],
    });
    expect(mockState.toasts).toContainEqual({ message: en.meetings.hrAttach.detachedToast, tone: 'success' });
  });

  it('blocks invisible-only PDPL subject names, requires human checkbox confirmation, and submits Vietnamese NFC cleanly with AI off', async () => {
    seedBaseQueries({ orgId: ORG_A, role: 'owner', meetingId: MEETING_A });

    const view = mount('vi');
    await view.render(
      <MeetingHrAttachPanel meetingId={MEETING_A} visibility="attendees" language="vi" isRecorder hasPublished />,
    );

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="meeting-hr-attach-open"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      setSelectValue(view.container.querySelector('[data-testid="meeting-hr-attach-target"]'), CAND_1);
      setCheckboxChecked(view.container.querySelector('[data-testid="meeting-hr-attach-confirm-checkbox"]'), true);
      await flushMicrotasks();
    });

    const subjectInput = () => view.container.querySelector('[data-testid="meeting-hr-attach-subject"]')!;
    const submitBtn = () => view.container.querySelector('[data-testid="meeting-hr-attach-submit"]')!;

    for (const invalid of ['\u200B', '\u202E', '\uD800', '\uDC00', '\u0000\u{E0001}', '  \u200B\u202E\uFEFF  ', 'A'.repeat(201)]) {
      await act(async () => {
        setInputValue(subjectInput(), invalid);
        await flushMicrotasks();
      });
      expect(submitBtn().disabled).toBe(true);
      await act(async () => {
        clickNode(submitBtn());
        await flushMicrotasks();
      });
    }
    expect(mockState.attachCalls).toHaveLength(0);

    // Vietnamese NFD + invisible chars + whitespace normalizes to NFC; human checkbox stays mandatory.
    const dirtyNfd = `  \u200B${'Nguyễn Thị Mai'.normalize('NFD')}\u202E\t  `;
    await act(async () => {
      setInputValue(subjectInput(), dirtyNfd);
      setCheckboxChecked(view.container.querySelector('[data-testid="meeting-hr-attach-confirm-checkbox"]'), false);
      await flushMicrotasks();
    });
    expect(submitBtn().disabled).toBe(true);

    await act(async () => {
      setCheckboxChecked(view.container.querySelector('[data-testid="meeting-hr-attach-confirm-checkbox"]'), true);
      await flushMicrotasks();
    });
    expect(submitBtn().disabled).toBe(false);

    await act(async () => {
      clickNode(submitBtn());
      await flushMicrotasks();
    });
    expect(mockState.attachCalls).toHaveLength(1);
    expect(mockState.attachCalls[0]?.consentSubjectName).toBe('Nguyễn Thị Mai'.normalize('NFC'));
    expect(mockState.attachCalls[0]?.confirmed).toBe(true);
    expect(mockState.toasts).toContainEqual({ message: viMessages.meetings.hrAttach.attachedToast, tone: 'success' });
  });

  it('renders recoverable linksQuery.error with >=44px retry button instead of null, and clears stale confirmRepeat/attach.error on field edits and non-repeat errors', async () => {
    let failLinks = true;
    mockState.listHandler = async () => {
      if (failLinks) throw new Error('HR links unavailable');
      return { enabled: true, legalSignOffReady: true, items: [] };
    };
    mockState.client.setQueryData(['org', 'get'], { orgId: ORG_A, role: 'owner' });
    mockState.client.setQueryData(['hr', 'recruiting', 'candidates', 'list', { input: {} }], CANDIDATES);

    const view = mount('en');
    await view.render(
      <MeetingHrAttachPanel meetingId={MEETING_A} visibility="attendees" language="vi" isRecorder hasPublished />,
    );

    const errorAlert = view.container.querySelector('[data-testid="load-error"]');
    const retryBtn = view.container.querySelector('[data-testid="load-error-retry"]');
    expect(errorAlert).not.toBeNull();
    expect(errorAlert?.getAttribute('role')).toBe('alert');
    expect(errorAlert?.textContent).toContain('HR links unavailable');
    expect(retryBtn).not.toBeNull();
    expect(retryBtn?.className).toContain('min-h-11');

    // Clicking retry refetches and recovers cleanly.
    failLinks = false;
    await act(async () => {
      clickNode(retryBtn);
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="load-error"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="meeting-hr-attach-open"]')).not.toBeNull();

    // Open form and trigger HR_MINUTES_ALREADY_ATTACHED -> confirmRepeat appears.
    let nextError: Error = makeCodedError('HR_MINUTES_ALREADY_ATTACHED', 'Already attached');
    mockState.attachHandler = () => Promise.reject(nextError);

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="meeting-hr-attach-open"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      setSelectValue(view.container.querySelector('[data-testid="meeting-hr-attach-target"]'), CAND_1);
      setCheckboxChecked(view.container.querySelector('[data-testid="meeting-hr-attach-confirm-checkbox"]'), true);
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="meeting-hr-attach-submit"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="meeting-hr-attach-repeat-alert"]')).not.toBeNull();

    // Non-HR_MINUTES_ALREADY_ATTACHED error clears confirmRepeat and displays the new error.
    nextError = makeCodedError('INTERNAL_ERROR', 'Temporary HR failure');
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="meeting-hr-attach-repeat-confirm"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="meeting-hr-attach-repeat-alert"]')).toBeNull();
    expect(view.container.textContent).toContain('Temporary HR failure');

    // Editing subjectName clears stale attach.error.
    await act(async () => {
      setInputValue(view.container.querySelector('[data-testid="meeting-hr-attach-subject"]'), 'Nguyễn Thị Mai Updated');
      await flushMicrotasks();
    });
    expect(view.container.textContent).not.toContain('Temporary HR failure');

    // Re-trigger confirmRepeat, then edit consentMethod -> clears confirmRepeat.
    nextError = makeCodedError('HR_MINUTES_ALREADY_ATTACHED', 'Already attached');
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="meeting-hr-attach-submit"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="meeting-hr-attach-repeat-alert"]')).not.toBeNull();
    await act(async () => {
      setSelectValue(view.container.querySelector('[data-testid="meeting-hr-attach-method"]'), 'in_invite');
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="meeting-hr-attach-repeat-alert"]')).toBeNull();

    // Re-trigger confirmRepeat, then toggle confirmed checkbox -> clears confirmRepeat.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="meeting-hr-attach-submit"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="meeting-hr-attach-repeat-alert"]')).not.toBeNull();
    await act(async () => {
      setCheckboxChecked(view.container.querySelector('[data-testid="meeting-hr-attach-confirm-checkbox"]'), false);
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="meeting-hr-attach-repeat-alert"]')).toBeNull();
  });

  it('links section aria-labelledby via unique useId(), mounts persistent copy role="status", sets aria-live="polite" on search status, and enforces >=44px confirm label', async () => {
    seedBaseQueries({ orgId: ORG_A, role: 'owner', meetingId: MEETING_A });

    const view = mount('en');
    await view.render(
      <>
        <MeetingHrAttachPanel meetingId={MEETING_A} visibility="attendees" language="vi" isRecorder hasPublished />
        <MeetingHrAttachPanel meetingId={MEETING_A} visibility="attendees" language="vi" isRecorder hasPublished />
      </>,
    );

    const sections = view.container.querySelectorAll('section[data-testid="meeting-hr-attach-panel"]');
    expect(sections).toHaveLength(2);
    const headingIds = sections.map((sec) => {
      const labelledBy = sec.getAttribute('aria-labelledby') ?? '';
      const heading = sec.querySelector('h3');
      expect(labelledBy).not.toBe('');
      expect(heading?.id).toBe(labelledBy);
      return labelledBy;
    });
    expect(new Set(headingIds).size).toBe(2);

    // Open first panel form and check persistent copy status, search live regions, and 44px checkbox label.
    await act(async () => {
      clickNode(sections[0]!.querySelector('[data-testid="meeting-hr-attach-open"]'));
      await flushMicrotasks();
    });

    const copyStatus = sections[0]!.querySelector('[data-testid="meeting-hr-attach-copy-status"]');
    expect(copyStatus).not.toBeNull();
    expect(copyStatus?.getAttribute('role')).toBe('status');
    expect(copyStatus?.getAttribute('aria-live')).toBe('polite');
    expect(copyStatus?.className).toContain('sr-only');
    expect(copyStatus?.textContent).toBe('');

    const confirmLabel = sections[0]!.querySelector('[data-testid="meeting-hr-attach-confirm-label"]');
    expect(confirmLabel).not.toBeNull();
    expect(confirmLabel?.className).toContain('min-h-11');

    const searchInput = sections[0]!.querySelector('[data-testid="meeting-hr-attach-target-search"]')!;
    await act(async () => {
      setInputValue(searchInput, 'nguyen');
      await flushMicrotasks();
    });
    const matchCount = sections[0]!.querySelector('[data-testid="meeting-hr-attach-match-count"]');
    expect(matchCount?.getAttribute('role')).toBe('status');
    expect(matchCount?.getAttribute('aria-live')).toBe('polite');

    await act(async () => {
      setInputValue(searchInput, 'khong-ton-tai');
      await flushMicrotasks();
    });
    const noMatch = sections[0]!.querySelector('[data-testid="meeting-hr-attach-no-match"]');
    expect(noMatch?.getAttribute('role')).toBe('status');
    expect(noMatch?.getAttribute('aria-live')).toBe('polite');
  });
});
