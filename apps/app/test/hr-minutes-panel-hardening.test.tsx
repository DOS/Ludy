// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for HrMinutesAttachSwitchCard and HrRecordMinutesPanel (#11314):
// - Explicit load error states with working Retry button (common.retry + retryLoad) instead of false off/adminOnly states
// - orgQuery.isPending gate before rendering adminOnly fallback
// - Synchronous ref locks (flippingRef / removingRef) preventing double-submit RPC races
// - Org slug, orgId, cache-epoch, and HR record (candidateId / employeeId) fencing + error reset on switch
// - Unknown enum (kind / sourceStatus / consentMethod) safety without MISSING_MESSAGE throws
// - PDPL text hygiene: C0/C1/BiDi/lone-surrogate stripping, Vietnamese NFC, raw UUID scrubbing in consentSummary.by, Invalid Date guard
// - Accessibility (type="button", max-md:min-h-11) and 100% AI-off functionality without coworker chat surfaces
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, cloneElement, createElement as h, useState, type ReactElement, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_MINUTES_COPY_NOTICE_VERSION,
  type HrMinutesAttachSwitchState,
  type HrMinutesCopyListResult,
  type HrMinutesCopyView,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ORG_A = '01900000-0000-7000-8000-000000000101';
const ORG_B = '01900000-0000-7000-8000-000000000102';
const CAND_1 = '01900000-0000-7000-8000-000000000201';
const CAND_2 = '01900000-0000-7000-8000-000000000202';
const EMP_1 = '01900000-0000-7000-8000-000000000301';
const MEETING_1 = '01900000-0000-7000-8000-000000000401';
const COPY_1 = '01900000-0000-7000-8000-000000000501';
const COPY_2 = '01900000-0000-7000-8000-000000000502';
const USER_UUID = '11111111-1111-4111-8111-111111111111';
const EMBEDDED_UUID = '22222222-2222-4222-8222-222222222222';

interface OrgQueryValue {
  orgId: string;
  slug: string;
  role: 'owner' | 'admin' | 'member' | 'viewer';
}

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  toasts: [] as Array<{ message: string; tone?: string }>,
  orgGetCalls: 0,
  orgGetImpl: null as null | (() => Promise<OrgQueryValue>),
  switchGetCalls: 0,
  switchGetImpl: null as null | (() => Promise<HrMinutesAttachSwitchState>),
  switchSetCalls: [] as Array<{ enabled: boolean }>,
  switchSetImpl: null as null | ((input: { enabled: boolean }) => Promise<HrMinutesAttachSwitchState>),
  copyListCalls: [] as Array<{ candidateId?: string; employeeId?: string }>,
  copyListImpl: null as null | ((input: { candidateId?: string; employeeId?: string }) => Promise<HrMinutesCopyListResult>),
  copyDeleteCalls: [] as Array<{ copyId: string }>,
  copyDeleteImpl: null as null | ((input: { copyId: string }) => Promise<{ copyId: string; deleted: boolean }>),
  formatDateTimeMode: 'normal' as 'normal' | 'throw' | 'invalid-string',
}));

function operationKey(path: readonly string[], input?: unknown, type?: 'query'): unknown[] {
  return [
    [...path],
    {
      ...(input !== undefined ? { input } : {}),
      ...(type !== undefined ? { type } : {}),
    },
  ];
}

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => operationKey(path, opts?.input);
        }
        if (prop === 'queryKey') {
          return (opts?: { input?: unknown }) => operationKey(path, opts?.input, 'query');
        }
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const queryKey = operationKey(path, opts?.input, 'query');
            const route = path.join('.');
            return {
              queryKey,
              queryFn: async () => {
                if (route === 'org.get') {
                  state.orgGetCalls += 1;
                  if (state.orgGetImpl) return state.orgGetImpl();
                  return { orgId: ORG_A, slug: 'org-a', role: 'owner' } satisfies OrgQueryValue;
                }
                if (route === 'org.hrMinutesAttach.get') {
                  state.switchGetCalls += 1;
                  if (state.switchGetImpl) return state.switchGetImpl();
                  return { enabled: false, legalSignOffReady: true } satisfies HrMinutesAttachSwitchState;
                }
                if (route === 'hr.minutesCopy.list') {
                  const input = (opts?.input ?? {}) as { candidateId?: string; employeeId?: string };
                  state.copyListCalls.push(input);
                  if (state.copyListImpl) return state.copyListImpl(input);
                  return { items: [] } satisfies HrMinutesCopyListResult;
                }
                return Promise.reject(new Error(`Unexpected query: ${route}`));
              },
            };
          };
        }
        if (prop === 'call') {
          return async (input: unknown) => {
            const route = path.join('.');
            if (route === 'org.hrMinutesAttach.set') {
              const payload = input as { enabled: boolean };
              state.switchSetCalls.push(payload);
              if (state.switchSetImpl) return state.switchSetImpl(payload);
              return { enabled: payload.enabled, legalSignOffReady: true } satisfies HrMinutesAttachSwitchState;
            }
            if (route === 'hr.minutesCopy.delete') {
              const payload = input as { copyId: string };
              state.copyDeleteCalls.push(payload);
              if (state.copyDeleteImpl) return state.copyDeleteImpl(payload);
              return { copyId: payload.copyId, deleted: true };
            }
            throw new Error(`Unexpected RPC call: ${route}`);
          };
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    queryClient: state.queryClient,
    errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  };
});

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone?: string) => {
    state.toasts.push({ message, ...(tone ? { tone } : {}) });
  },
}));

vi.mock('../src/i18n/provider.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/i18n/provider.tsx')>();
  return {
    ...actual,
    useFormat: () => {
      const bound = actual.useFormat();
      return {
        ...bound,
        dateTime: (value: string | null | undefined) => {
          if (state.formatDateTimeMode === 'throw') {
            throw new RangeError('Invalid time value');
          }
          if (state.formatDateTimeMode === 'invalid-string') {
            return 'Invalid Date';
          }
          return bound.dateTime(value);
        },
      };
    },
  };
});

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

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { HrMinutesAttachSwitchCard } = await import('../src/components/hr-minutes-attach-switch.tsx');
const {
  HrRecordMinutesPanel,
  formatConsentConfirmedBy,
  formatSafeConsentDateTime,
  sanitizeHrMinutesInline,
  sanitizeHrMinutesMultiline,
} = await import('../src/components/hr-record-minutes-panel.tsx');
const { retryFocus } = await import('../src/components/ui.tsx');

const domHarness = createScopedDomHarness();

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(ticks = 5) {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function wrap(node: ReactNode, locale: 'en' | 'vi' = 'vi') {
  return (
    <StrictMode>
      <QueryClientProvider client={state.queryClient}>
        <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
          {node}
        </IntlProvider>
      </QueryClientProvider>
    </StrictMode>
  );
}

async function mount(node: ReactNode, locale: 'en' | 'vi' = 'vi'): Promise<{ container: FakeDomNode; root: Root }> {
  const body = domHarness.installScopedDom();
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  domHarness.setMountedRoot(root);
  await act(async () => {
    root.render(wrap(node, locale));
    await flush();
  });
  return { container, root };
}

async function click(node: FakeDomNode | null | undefined) {
  if (!node) throw new Error('Expected DOM node to click');
  await act(async () => {
    node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    await flush(3);
  });
}

function makeCopy(over: Partial<HrMinutesCopyView> = {}): HrMinutesCopyView {
  return {
    id: COPY_1,
    kind: 'interview',
    candidateId: CAND_1,
    employeeId: null,
    meetingId: MEETING_1,
    language: 'vi',
    minutesKey: 'a'.repeat(64),
    summary: 'Ung vien dap ung tot yeu cau.',
    decisions: ['Gui thu moi nhan viec'],
    actionItems: [{ title: 'Chot luong', who: 'Lan', when: 'Thu 5' }],
    feature: 'manual',
    consentMethod: 'told_at_start',
    consentConfirmedBy: USER_UUID,
    consentConfirmedByName: 'Lan',
    consentConfirmedAt: '2026-12-03T01:00:00.000Z',
    consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
    consentSubjectName: 'Nguyen Thi Mai',
    erasedAt: null,
    createdAt: '2026-12-03T01:00:00.000Z',
    updatedAt: '2026-12-03T01:00:00.000Z',
    sourceStatus: 'current',
    ...over,
  };
}

function seedOrg(org: OrgQueryValue = { orgId: ORG_A, slug: 'org-a', role: 'owner' }) {
  state.queryClient.setQueryData(operationKey(['org', 'get'], undefined, 'query'), org);
}

beforeEach(() => {
  state.queryClient.clear();
  state.toasts = [];
  state.orgGetCalls = 0;
  state.orgGetImpl = null;
  state.switchGetCalls = 0;
  state.switchGetImpl = null;
  state.switchSetCalls = [];
  state.switchSetImpl = null;
  state.copyListCalls = [];
  state.copyListImpl = null;
  state.copyDeleteCalls = [];
  state.copyDeleteImpl = null;
  state.formatDateTimeMode = 'normal';
  retryFocus.pending = false;
  setCurrentOrg('org-a');
});

afterEach(async () => {
  await domHarness.teardownScopedDom();
  state.queryClient.clear();
  setCurrentOrg(null);
  retryFocus.pending = false;
  vi.restoreAllMocks();
});

describe('HrMinutesAttachSwitchCard hardening (#11314)', () => {
  it('shows explicit ErrorText + working Retry button on query.error without falsely rendering stateOff or legalPending', async () => {
    seedOrg({ orgId: ORG_A, slug: 'org-a', role: 'owner' });
    let attempt = 0;
    state.switchGetImpl = async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('switch fetch boom');
      return { enabled: true, legalSignOffReady: true };
    };

    const { container } = await mount(<HrMinutesAttachSwitchCard />, 'vi');

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('switch fetch boom');
    expect(container.textContent).not.toContain(viMessages.meetings.hrMinutesAttachSwitch.stateOff);
    expect(container.textContent).not.toContain(viMessages.meetings.hrMinutesAttachSwitch.legalPending);
    expect(container.textContent).not.toContain(viMessages.meetings.hrMinutesAttachSwitch.adminOnly);
    expect(container.querySelector('[data-testid="hr-minutes-attach-switch-toggle"]')).toBeNull();

    const retryBtn = container.querySelector('[data-testid="hr-minutes-attach-switch-retry"]');
    expect(retryBtn).not.toBeNull();
    expect(retryBtn?.textContent).toContain(viMessages.common.retry);
    expect(retryBtn?.getAttribute('type')).toBe('button');
    expect(retryBtn?.className).toContain('max-md:min-h-11');

    await click(retryBtn);

    expect(state.switchGetCalls).toBe(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[data-testid="hr-minutes-attach-switch-state"]')?.textContent).toBe(
      viMessages.meetings.hrMinutesAttachSwitch.stateOn,
    );
    const toggleBtn = container.querySelector('[data-testid="hr-minutes-attach-switch-toggle"]');
    expect(toggleBtn).not.toBeNull();
    expect(toggleBtn?.getAttribute('type')).toBe('button');
    expect(toggleBtn?.className).toContain('max-md:min-h-11');
  });

  it('shows explicit ErrorText + working Retry button on orgQuery.error without falsely rendering adminOnly', async () => {
    state.queryClient.setQueryData(operationKey(['org', 'hrMinutesAttach', 'get'], {}, 'query'), {
      enabled: false,
      legalSignOffReady: true,
    });
    let attempt = 0;
    state.orgGetImpl = async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('org lookup failed');
      return { orgId: ORG_A, slug: 'org-a', role: 'admin' };
    };

    const { container } = await mount(<HrMinutesAttachSwitchCard />, 'en');

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('org lookup failed');
    expect(container.textContent).not.toContain(en.meetings.hrMinutesAttachSwitch.adminOnly);
    expect(container.textContent).not.toContain(en.meetings.hrMinutesAttachSwitch.stateOff);

    const retryBtn = container.querySelector('[data-testid="hr-minutes-attach-switch-retry"]');
    expect(retryBtn?.textContent).toContain(en.common.retry);
    await click(retryBtn);

    expect(state.orgGetCalls).toBe(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[data-testid="hr-minutes-attach-switch-toggle"]')).not.toBeNull();
  });

  it('waits for orgQuery.isPending before rendering adminOnly fallback', async () => {
    state.queryClient.setQueryData(operationKey(['org', 'hrMinutesAttach', 'get'], {}, 'query'), {
      enabled: false,
      legalSignOffReady: true,
    });
    const orgDeferred = deferred<OrgQueryValue>();
    state.orgGetImpl = () => orgDeferred.promise;

    const { container } = await mount(<HrMinutesAttachSwitchCard />, 'en');

    expect(container.textContent).not.toContain(en.meetings.hrMinutesAttachSwitch.adminOnly);
    expect(container.querySelector('[data-testid="hr-minutes-attach-switch-card"]')).toBeNull();

    await act(async () => {
      orgDeferred.resolve({ orgId: ORG_A, slug: 'org-a', role: 'member' });
      await flush();
    });

    expect(container.querySelector('[data-testid="hr-minutes-attach-switch-card"]')).not.toBeNull();
    expect(container.textContent).toContain(en.meetings.hrMinutesAttachSwitch.adminOnly);
    expect(container.querySelector('[data-testid="hr-minutes-attach-switch-toggle"]')).toBeNull();
  });

  it('enforces synchronous flippingRef lock so rapid double-clicks dispatch at most one RPC', async () => {
    seedOrg({ orgId: ORG_A, slug: 'org-a', role: 'owner' });
    state.queryClient.setQueryData(operationKey(['org', 'hrMinutesAttach', 'get'], {}, 'query'), {
      enabled: false,
      legalSignOffReady: true,
    });
    const pendingSet = deferred<HrMinutesAttachSwitchState>();
    state.switchSetImpl = () => pendingSet.promise;

    const { container } = await mount(<HrMinutesAttachSwitchCard />, 'vi');
    const toggleBtn = container.querySelector('[data-testid="hr-minutes-attach-switch-toggle"]');
    expect(toggleBtn).not.toBeNull();
    expect(toggleBtn?.getAttribute('type')).toBe('button');
    expect(toggleBtn?.className).toContain('max-md:min-h-11');

    await act(async () => {
      toggleBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      toggleBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await flush(2);
    });

    expect(state.switchSetCalls).toEqual([{ enabled: true }]);

    await act(async () => {
      pendingSet.resolve({ enabled: true, legalSignOffReady: true });
      await flush();
    });

    expect(state.toasts).toEqual([{ message: viMessages.meetings.hrMinutesAttachSwitch.saved, tone: 'success' }]);
  });

  it('fences flip callbacks on org slug + cache epoch and resets stale flip errors when org changes', async () => {
    seedOrg({ orgId: ORG_A, slug: 'org-a', role: 'owner' });
    state.queryClient.setQueryData(operationKey(['org', 'hrMinutesAttach', 'get'], {}, 'query'), {
      enabled: false,
      legalSignOffReady: true,
    });

    const invalidateSpy = vi.spyOn(state.queryClient, 'invalidateQueries');
    const pendingSet = deferred<HrMinutesAttachSwitchState>();
    state.switchSetImpl = () => pendingSet.promise;

    const { container, root } = await mount(<HrMinutesAttachSwitchCard />, 'vi');
    const toggleBtn = container.querySelector('[data-testid="hr-minutes-attach-switch-toggle"]');
    await click(toggleBtn);
    expect(state.switchSetCalls).toHaveLength(1);

    // Switch org + clear cache while mutation is in flight.
    await act(async () => {
      setCurrentOrg('org-b');
      state.queryClient.clear();
      seedOrg({ orgId: ORG_B, slug: 'org-b', role: 'owner' });
      state.queryClient.setQueryData(operationKey(['org', 'hrMinutesAttach', 'get'], {}, 'query'), {
        enabled: false,
        legalSignOffReady: true,
      });
      root.render(wrap(<HrMinutesAttachSwitchCard />, 'vi'));
      await flush();
    });

    // Resolve stale org-a mutation: must not toast or invalidate org-b queries.
    await act(async () => {
      pendingSet.resolve({ enabled: true, legalSignOffReady: true });
      await flush();
    });

    expect(state.toasts).toEqual([]);
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Now fail a flip in org-b, verify ErrorText displays, then switch back to org-a and verify error resets.
    state.switchSetImpl = async () => {
      throw new Error('org-b toggle denied');
    };
    await click(container.querySelector('[data-testid="hr-minutes-attach-switch-toggle"]'));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('org-b toggle denied');

    await act(async () => {
      setCurrentOrg('org-a');
      bumpCacheEpoch(state.queryClient);
      seedOrg({ orgId: ORG_A, slug: 'org-a', role: 'owner' });
      root.render(wrap(<HrMinutesAttachSwitchCard />, 'vi'));
      await flush();
    });

    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('cancels stale flip toast, invalidation, and error when cache epoch bumps within the same org', async () => {
    seedOrg({ orgId: ORG_A, slug: 'org-a', role: 'owner' });
    state.queryClient.setQueryData(operationKey(['org', 'hrMinutesAttach', 'get'], {}, 'query'), {
      enabled: false,
      legalSignOffReady: true,
    });
    const invalidateSpy = vi.spyOn(state.queryClient, 'invalidateQueries');
    const pendingSet = deferred<HrMinutesAttachSwitchState>();
    state.switchSetImpl = () => pendingSet.promise;

    const { container } = await mount(<HrMinutesAttachSwitchCard />, 'vi');
    await click(container.querySelector('[data-testid="hr-minutes-attach-switch-toggle"]'));

    bumpCacheEpoch(state.queryClient);

    await act(async () => {
      pendingSet.reject(new Error('stale epoch rejection'));
      await flush();
    });

    expect(state.toasts).toEqual([]);
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});

describe('HrRecordMinutesPanel hardening (#11314)', () => {
  it('displays ErrorText + working Retry button on listQuery.error with max-md:min-h-11 touch targets', async () => {
    seedOrg({ orgId: ORG_A, slug: 'org-a', role: 'owner' });
    let attempt = 0;
    state.copyListImpl = async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('minutes list unavailable');
      return { items: [makeCopy()] };
    };

    const { container } = await mount(<HrRecordMinutesPanel candidateId={CAND_1} />, 'vi');

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('minutes list unavailable');
    const retryBtn = container.querySelector('[data-testid="hr-record-minutes-retry"]');
    expect(retryBtn).not.toBeNull();
    expect(retryBtn?.textContent).toContain(viMessages.common.retry);
    expect(retryBtn?.getAttribute('type')).toBe('button');
    expect(retryBtn?.className).toContain('max-md:min-h-11');

    await click(retryBtn);

    expect(state.copyListCalls).toHaveLength(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[data-testid="hr-record-minutes-card"]')).not.toBeNull();

    const detachBtn = container.querySelector(`[data-testid="hr-record-minutes-remove-${COPY_1}"]`);
    expect(detachBtn).not.toBeNull();
    expect(detachBtn?.getAttribute('type')).toBe('button');
    expect(detachBtn?.className).toContain('max-md:min-h-11');
    expect(container.textContent).not.toContain('Hỏi ');
  });

  it('enforces synchronous removingRef lock so rapid double-confirms dispatch at most one delete RPC', async () => {
    seedOrg({ orgId: ORG_A, slug: 'org-a', role: 'admin' });
    state.copyListImpl = async () => ({ items: [makeCopy()] });
    const pendingDelete = deferred<{ copyId: string; deleted: boolean }>();
    state.copyDeleteImpl = () => pendingDelete.promise;

    const { container } = await mount(<HrRecordMinutesPanel candidateId={CAND_1} />, 'vi');
    await click(container.querySelector(`[data-testid="hr-record-minutes-remove-${COPY_1}"]`));

    const acceptBtn = container.querySelector('[data-testid="mock-confirm-accept"]');
    expect(acceptBtn).not.toBeNull();

    await act(async () => {
      acceptBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      acceptBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await flush(2);
    });

    expect(state.copyDeleteCalls).toEqual([{ copyId: COPY_1 }]);

    await act(async () => {
      pendingDelete.resolve({ copyId: COPY_1, deleted: true });
      await flush();
    });

    expect(state.toasts).toEqual([{ message: viMessages.hrMinutesCopy.removed, tone: 'success' }]);
  });

  it('fences remove callbacks on record switch (candidateId / employeeId), org slug, and cache epoch and resets errors', async () => {
    seedOrg({ orgId: ORG_A, slug: 'org-a', role: 'owner' });
    state.copyListImpl = async (input) => {
      if (input.candidateId === CAND_1) return { items: [makeCopy({ id: COPY_1, candidateId: CAND_1 })] };
      if (input.candidateId === CAND_2) return { items: [makeCopy({ id: COPY_2, candidateId: CAND_2 })] };
      return {
        items: [makeCopy({ id: COPY_2, kind: 'one_on_one', candidateId: null, employeeId: EMP_1 })],
      };
    };

    const invalidateSpy = vi.spyOn(state.queryClient, 'invalidateQueries');
    const pendingCand1Delete = deferred<{ copyId: string; deleted: boolean }>();
    state.copyDeleteImpl = () => pendingCand1Delete.promise;

    const { container, root } = await mount(<HrRecordMinutesPanel candidateId={CAND_1} />, 'vi');

    await click(container.querySelector(`[data-testid="hr-record-minutes-remove-${COPY_1}"]`));
    await click(container.querySelector('[data-testid="mock-confirm-accept"]'));
    expect(state.copyDeleteCalls).toEqual([{ copyId: COPY_1 }]);

    // Switch HR record from CAND_1 to CAND_2 while CAND_1 remove is still in flight.
    await act(async () => {
      root.render(wrap(<HrRecordMinutesPanel candidateId={CAND_2} />, 'vi'));
      await flush();
    });

    // Resolve stale CAND_1 delete: must cancel toast and invalidation.
    await act(async () => {
      pendingCand1Delete.resolve({ copyId: COPY_1, deleted: true });
      await flush();
    });

    expect(state.toasts).toEqual([]);
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Fail a remove on CAND_2 so error renders, then switch to employeeId and verify stale error clears.
    state.copyDeleteImpl = async () => {
      throw new Error('cand-2 delete failed');
    };
    await click(container.querySelector(`[data-testid="hr-record-minutes-remove-${COPY_2}"]`));
    await click(container.querySelector('[data-testid="mock-confirm-accept"]'));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('cand-2 delete failed');
    expect(state.toasts).toHaveLength(1);

    await act(async () => {
      root.render(wrap(<HrRecordMinutesPanel employeeId={EMP_1} />, 'vi'));
      await flush();
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();

    // Start remove on EMP_1, then switch org + bump cache epoch before rejection -> zero stale toast/error.
    state.toasts = [];
    const pendingEmpDelete = deferred<{ copyId: string; deleted: boolean }>();
    state.copyDeleteImpl = () => pendingEmpDelete.promise;
    await click(container.querySelector(`[data-testid="hr-record-minutes-remove-${COPY_2}"]`));
    await click(container.querySelector('[data-testid="mock-confirm-accept"]'));

    await act(async () => {
      setCurrentOrg('org-b');
      bumpCacheEpoch(state.queryClient);
      seedOrg({ orgId: ORG_B, slug: 'org-b', role: 'owner' });
      root.render(wrap(<HrRecordMinutesPanel employeeId={EMP_1} />, 'vi'));
      await flush();
    });

    await act(async () => {
      pendingEmpDelete.reject(new Error('stale org-a delete failure'));
      await flush();
    });

    expect(state.toasts).toEqual([]);
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('handles unknown kind, sourceStatus, and consentMethod values safely without throwing MISSING_MESSAGE', async () => {
    seedOrg({ orgId: ORG_A, slug: 'org-a', role: 'owner' });
    const unknownEnumItem = makeCopy({
      kind: 'panel_review_v2' as HrMinutesCopyView['kind'],
      sourceStatus: 'archived_externally' as HrMinutesCopyView['sourceStatus'],
      consentMethod: '__proto__' as HrMinutesCopyView['consentMethod'],
    });
    state.copyListImpl = async () => ({ items: [unknownEnumItem] });

    const { container } = await mount(<HrRecordMinutesPanel candidateId={CAND_1} />, 'vi');

    expect(container.querySelector('[data-testid="hr-record-minutes-card"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="hr-record-minutes-source-status"]')?.textContent).toBe(
      viMessages.hrMinutesCopy.sourceStatus.unknown,
    );
    expect(container.textContent).not.toContain('MISSING_MESSAGE');
    expect(container.textContent).not.toContain('panel_review_v2');
    expect(container.textContent).not.toContain('__proto__');
  });

  it('scrubs raw UUIDs, guards corrupt consentConfirmedAt against Invalid Date, and sanitizes BiDi/control/lone-surrogate Vietnamese text', async () => {
    seedOrg({ orgId: ORG_A, slug: 'org-a', role: 'owner' });
    const dirtyItems: HrMinutesCopyView[] = [
      makeCopy({
        id: COPY_1,
        consentSubjectName: `\u202ENguye\u0302\u0303n\u0000 Thi\u0323\u0085 Mai\uD800 (${EMBEDDED_UUID})\u202C`,
        consentConfirmedBy: USER_UUID,
        consentConfirmedByName: '   \t\u200b  ',
        consentConfirmedAt: 'not-a-real-timestamp',
        summary: '\u202ETo\u0301m ta\u0306\u0301t\u0007 do\u0300ng 1\r\nDo\u0300ng\u0085 2\uD800',
        decisions: ['\u2066Chuye\u0302\u0309n vo\u0300ng\u0000\u2069'],
        actionItems: [
          {
            title: '\u200FGu\u031B\u0309i offer\u0007',
            who: `Ha\u0300 (${EMBEDDED_UUID})`,
            when: 'Thu\u031B\u0301 6\u202E',
          },
        ],
      }),
      makeCopy({
        id: COPY_2,
        consentSubjectName: 'Tran Van An',
        consentConfirmedBy: USER_UUID,
        consentConfirmedByName: EMBEDDED_UUID,
        consentConfirmedAt: '2026-12-03T01:00:00.000Z',
      }),
    ];
    state.copyListImpl = async () => ({ items: dirtyItems });
    state.formatDateTimeMode = 'invalid-string';

    const { container } = await mount(<HrRecordMinutesPanel candidateId={CAND_1} />, 'vi');
    const consentNodes = container.querySelectorAll('[data-testid="hr-record-minutes-consent"]');
    expect(consentNodes).toHaveLength(2);

    const firstConsent = consentNodes[0]?.textContent ?? '';
    expect(firstConsent).toContain('Nguyễn Thị Mai');
    expect(firstConsent).not.toContain(USER_UUID);
    expect(firstConsent).not.toContain(EMBEDDED_UUID);
    expect(firstConsent).not.toMatch(/Invalid\s+Date/i);
    expect(firstConsent).not.toMatch(/[\p{Cc}\p{Cf}\p{Cs}]/u);

    const secondConsent = consentNodes[1]?.textContent ?? '';
    expect(secondConsent).not.toContain(USER_UUID);
    expect(secondConsent).not.toContain(EMBEDDED_UUID);
    expect(secondConsent).not.toMatch(/Invalid\s+Date/i);

    const summaryText = container.querySelector('[data-testid="hr-record-minutes-summary"]')?.textContent ?? '';
    expect(summaryText).toBe('Tóm tắt dòng 1\nDòng 2');
    expect(container.textContent).toContain('Chuyển vòng');
    expect(container.textContent).toContain('Gửi offer (Hà · Thứ 6)');
  });

  it('pure PDPL sanitization and safe date/confirmer helpers handle adversarial inputs cleanly', () => {
    expect(sanitizeHrMinutesInline('\u0000\u0085\u202ENguye\u0302\u0303n\uD800 Thi\u0323 Mai\u202C')).toBe(
      'Nguyễn Thị Mai',
    );
    expect(sanitizeHrMinutesInline(`Lan (${EMBEDDED_UUID})`, { stripUuids: true })).toBe('Lan');
    expect(sanitizeHrMinutesMultiline('Do\u0300ng 1\r\n\r\n\r\nDo\u0300ng\u202E 2\uDC00')).toBe('Dòng 1\n\nDòng 2');

    expect(formatConsentConfirmedBy(null)).toBe('-');
    expect(formatConsentConfirmedBy('   \u200b\t ')).toBe('-');
    expect(formatConsentConfirmedBy(USER_UUID)).toBe('-');
    expect(formatConsentConfirmedBy(`11111111-\u202E1111-4111-8111-111111111111`)).toBe('-');
    expect(formatConsentConfirmedBy(`Nguye\u0302\u0303n Lan (${EMBEDDED_UUID})`)).toBe('Nguyễn Lan');

    expect(formatSafeConsentDateTime('not-a-date', () => 'should-not-run')).toBe('-');
    expect(formatSafeConsentDateTime('', () => 'should-not-run')).toBe('-');
    expect(formatSafeConsentDateTime('2026-12-03T01:00:00.000Z', () => 'Invalid Date')).toBe('-');
    expect(
      formatSafeConsentDateTime('2026-12-03T01:00:00.000Z', () => {
        throw new RangeError('boom');
      }),
    ).toBe('-');
    expect(formatSafeConsentDateTime('2026-12-03T01:00:00.000Z', () => '03/12/2026 08:00')).toBe('03/12/2026 08:00');
  });
});
