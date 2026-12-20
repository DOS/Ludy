// SPDX-License-Identifier: AGPL-3.0-only
// The owner's meeting deletion section of the personal-data screen (#2703, #10755):
// - SSR coverage: owner sees every meeting of the org as metadata only with delete per row, never a title; admin does not see it; apps_off/entitlement rules hold.
// - StrictMode mounted DOM & helper hardening tests (#10755):
//   1. Synchronous in-flight delete lock on ConfirmDialog.onConfirm and StepUpPrompt.onVerified (double-click / Enter+Space fires strictly once, never resets while in flight).
//   2. Org-scope isolation via optional orgSlug prop (and getCurrentOrg() fallback), { orgSlug } queryKey scoping, synchronous state/cursor/modal/step-up reset, and stale settlement suppression.
//   3. Scoped post-delete invalidation to orpc.meetings.ownerList.key() only, disabled pagination & row triggers while fetching/deleting, and explicit type="button" on all non-submit buttons.
//   4. Safe date/dateTime formatting (impossible dates, malformed strings, RangeError -> '-') and recorder-name sanitization (control/bidi/zero-width stripped, NFC, safe fallback without leaking raw IDs).
//   5. Accessibility: useId() heading IDs, aria-live="polite" on filter-empty status, min-h-11 sm:min-h-9 tap targets, and 100% AI-off operation.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeetingOwnerList, MeetingOwnerListItem } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  scopedClient: null as unknown as QueryClient,
  modules: ['meetings'] as string[],
  currentOrg: 'acme' as string | null,
  ownerListCalls: [] as Array<{ input: Record<string, unknown> | undefined; org: string | null }>,
  ownerListHandler: null as null | ((input?: Record<string, unknown>) => Promise<MeetingOwnerList>),
  ownerDeleteCalls: [] as Array<{ meetingId: string; org: string | null }>,
  ownerDeleteHandler: null as null | ((input: { meetingId: string }) => Promise<{ deleted: true }>),
  toasts: [] as Array<{ message: string; tone?: string }>,
  stepUpMounts: 0,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone?: string) => {
    state.toasts.push(tone ? { message, tone } : { message });
  },
}));

vi.mock('../src/components/confirm-dialog.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    ConfirmDialog: ({
      open,
      onOpenChange,
      title,
      description,
      confirm,
      onConfirm,
    }: {
      open?: boolean;
      onOpenChange?: (next: boolean) => void;
      title: string;
      description: string;
      confirm: string;
      onConfirm: () => void;
    }) =>
      open
        ? h(
            'div',
            { role: 'dialog', 'data-testid': 'mock-confirm-dialog' },
            h('p', { 'data-testid': 'mock-confirm-title' }, title),
            h('p', { 'data-testid': 'mock-confirm-description' }, description),
            h(
              'button',
              {
                type: 'button',
                'data-testid': 'mock-confirm-cancel',
                onClick: () => onOpenChange?.(false),
              },
              'Cancel',
            ),
            h(
              'button',
              {
                type: 'button',
                'data-testid': 'mock-confirm-accept',
                onClick: onConfirm,
              },
              confirm,
            ),
          )
        : null,
  };
});

vi.mock('../src/components/two-factor.tsx', async () => {
  const { createElement: h, useEffect } = await import('react');
  return {
    StepUpPrompt: ({
      action,
      onVerified,
      onCancel,
    }: {
      action: string;
      onVerified: () => void;
      onCancel?: () => void;
    }) => {
      useEffect(() => {
        state.stepUpMounts += 1;
      }, []);
      return h(
        'div',
        { 'data-testid': 'mock-step-up-prompt', 'data-action': action },
        h('button', { type: 'button', 'data-testid': 'mock-step-up-verify', onClick: onVerified }, 'Verify'),
        onCancel
          ? h('button', { type: 'button', 'data-testid': 'mock-step-up-cancel', onClick: onCancel }, 'Cancel')
          : null,
      );
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            const key = opts?.input !== undefined ? [...path, opts.input] : path;
            return {
              queryKey: key,
              queryFn: async () => {
                if (route === 'meetings.ownerList') {
                  state.ownerListCalls.push({ input: opts?.input, org: state.currentOrg });
                  if (state.ownerListHandler) {
                    return state.ownerListHandler(opts?.input);
                  }
                  return { items: [], next: null };
                }
                return Promise.reject(new Error('not fetched'));
              },
            };
          };
        }
        if (prop === 'mutationOptions') return () => ({});
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input?: unknown) => {
            const route = path.join('.');
            if (route === 'meetings.ownerDelete') {
              const typed = input as { meetingId: string };
              state.ownerDeleteCalls.push({ meetingId: typed.meetingId, org: state.currentOrg });
              if (state.ownerDeleteHandler) {
                return state.ownerDeleteHandler(typed);
              }
              return { deleted: true };
            }
            return {};
          };
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    queryClient: state.qc,
    getCurrentOrg: () => state.currentOrg,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: (e: unknown) =>
      Boolean(e && typeof e === 'object' && (e as { code?: unknown }).code === 'STEP_UP_REQUIRED'),
  };
});

vi.mock('../src/lib/auth.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getConfig: () => ({ modules: state.modules }),
}));

// Bootstrap scoped DOM before loading react-dom/client so React 19 registers event listeners on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { setOrgModules } = await import('../src/lib/org-modules.ts');
const { PersonalDataPage } = await import('../src/routes/personal-data.tsx');
const {
  MeetingOwnerDeletion,
  safeFormatOwnerDate,
  safeFormatOwnerDateTime,
  sanitizeOwnerRecorderName,
} = await import('../src/components/meeting-owner-deletion.tsx');

const RECORDER = '00000000-0000-7000-8000-0000000000b1';
const RECORDER_B = '00000000-0000-7000-8000-0000000000b2';
const MEETING_1 = '00000000-0000-7000-8000-0000000000c1';
const MEETING_2 = '00000000-0000-7000-8000-0000000000c2';
const MEETING_B1 = '00000000-0000-7000-8000-0000000000d1';

const sampleItem = (over: Partial<MeetingOwnerListItem> = {}): MeetingOwnerListItem => ({
  id: MEETING_1,
  recorderUserId: RECORDER,
  startedAt: '2026-11-01T02:00:00.000Z',
  visibility: 'attendees',
  status: 'completed',
  audioRetentionDate: '2027-02-01',
  videoRetentionDate: '2026-12-01',
  textRetentionDate: null,
  ...over,
});

const page: MeetingOwnerList = {
  items: [sampleItem()],
  next: { afterStartedAt: '2026-11-01T02:00:00.000Z', afterId: MEETING_1 },
};

type OrgAppSeed = { id: string; deployment: boolean; entitled: boolean; enabled: boolean; effective: boolean };

function renderSsr(
  locale: 'vi' | 'en',
  role: 'owner' | 'admin',
  options: { deployed?: string[]; orgModules?: readonly string[] | null; orgApps?: OrgAppSeed[] } = {},
): string {
  state.modules = options.deployed ?? ['meetings'];
  state.currentOrg = 'acme';
  setOrgModules(options.orgModules ?? null);
  const qc = state.qc;
  qc.clear();
  qc.setQueryData(['org', 'get'], { role, members: [{ userId: RECORDER, displayName: 'Chị Lan', email: 'lan@example.test', role: 'member' }] });
  if (options.orgApps !== undefined) {
    qc.setQueryData(['org', 'apps'], { apps: options.orgApps, version: 2, canChange: true });
  }
  qc.setQueryData(['meetings', 'ownerList', {}, { orgSlug: 'acme' }], page);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <PersonalDataPage />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function clickNode(node: FakeDomNode | null): void {
  if (!node) throw new Error('missing clickable node');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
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

describe('the owner meeting deletion section (#2703)', () => {
  afterEach(() => {
    state.modules = ['meetings'];
    state.currentOrg = 'acme';
    setOrgModules(null);
  });

  it('shows an owner each meeting as metadata with a delete button, in Vietnamese', () => {
    const html = renderSsr('vi', 'owner');
    expect(html).toContain('data-testid="meeting-owner-deletion"');
    expect(html).toContain('Xóa cuộc họp');
    expect(html).toContain('Chị Lan');
    expect(html).toContain('Chỉ người tham dự');
    expect(html).toContain('Đã xong');
    expect(html).toContain('Chữ: giữ đến khi có người xóa');
    expect(html).toContain('Video: ');
    expect(html).toContain('Trang sau');
    expect(html.match(/data-testid="meeting-owner-row"/g)).toHaveLength(1);
  });

  it('labels the section in English', () => {
    const html = renderSsr('en', 'owner');
    expect(html).toContain('Meeting deletion');
    expect(html).toContain('Attendees only');
    expect(html).toContain('Text: kept until someone deletes it');
    expect(html).toContain('>Delete<');
  });

  it('is not shown to an admin', () => {
    expect(renderSsr('vi', 'admin')).not.toContain('data-testid="meeting-owner-deletion"');
  });

  it('stays visible and renders meetings for an owner when Meetings is turned off for the org (apps_off), while remaining hidden for admins (#3507)', () => {
    const orgApps: OrgAppSeed[] = [{ id: 'meetings', deployment: true, entitled: true, enabled: false, effective: false }];
    const viHtml = renderSsr('vi', 'owner', { deployed: ['meetings'], orgModules: ['kernel'], orgApps });
    expect(viHtml).toContain('data-testid="meeting-owner-deletion"');
    expect(viHtml).toContain('Xóa cuộc họp');
    expect(viHtml).toContain('Chị Lan');
    expect(viHtml.match(/data-testid="meeting-owner-row"/g)).toHaveLength(1);

    const enHtml = renderSsr('en', 'owner', { deployed: ['meetings'], orgModules: ['kernel'], orgApps });
    expect(enHtml).toContain('data-testid="meeting-owner-deletion"');
    expect(enHtml).toContain('>Delete<');

    expect(renderSsr('vi', 'admin', { deployed: ['meetings'], orgModules: ['kernel'], orgApps })).not.toContain('data-testid="meeting-owner-deletion"');
  });

  it('is hidden when Meetings is not entitled in the org plan or not deployed (#3507)', () => {
    const notEntitled = renderSsr('vi', 'owner', {
      deployed: ['meetings'],
      orgModules: ['kernel'],
      orgApps: [{ id: 'meetings', deployment: true, entitled: false, enabled: true, effective: false }],
    });
    expect(notEntitled).not.toContain('data-testid="meeting-owner-deletion"');

    const notDeployed = renderSsr('vi', 'owner', {
      deployed: [],
      orgModules: ['kernel'],
      orgApps: [{ id: 'meetings', deployment: false, entitled: true, enabled: true, effective: false }],
    });
    expect(notDeployed).not.toContain('data-testid="meeting-owner-deletion"');
  });
});

describe('MeetingOwnerDeletion safe formatting & recorder sanitization helpers (#10755)', () => {
  it('rejects impossible calendar dates, malformed strings, and RangeError throws in safeFormatOwnerDate and safeFormatOwnerDateTime', () => {
    const echo = (v: string | null | undefined) => `formatted:${v ?? ''}`;
    const throwing = () => {
      throw new RangeError('Invalid time value');
    };

    expect(safeFormatOwnerDate('2027-02-01', echo)).toBe('formatted:2027-02-01');
    expect(safeFormatOwnerDate('2024-02-29', echo)).toBe('formatted:2024-02-29');
    expect(safeFormatOwnerDate('2026-02-29', echo)).toBe('-');
    expect(safeFormatOwnerDate('2026-02-30', echo)).toBe('-');
    expect(safeFormatOwnerDate('2026-13-45', echo)).toBe('-');
    expect(safeFormatOwnerDate('not-a-date', echo)).toBe('-');
    expect(safeFormatOwnerDate('', echo)).toBe('-');
    expect(safeFormatOwnerDate(null, echo)).toBe('-');
    expect(safeFormatOwnerDate('2027-02-01', throwing)).toBe('-');
    expect(safeFormatOwnerDate('2027-02-01', () => 'Invalid Date')).toBe('-');

    expect(safeFormatOwnerDateTime('2026-11-01T02:00:00.000Z', echo)).toBe('formatted:2026-11-01T02:00:00.000Z');
    expect(safeFormatOwnerDateTime('2026-11-01 02:00:00+00', echo)).toBe('formatted:2026-11-01T02:00:00+00:00');
    expect(safeFormatOwnerDateTime('2026-02-30T02:00:00.000Z', echo)).toBe('-');
    expect(safeFormatOwnerDateTime('2026-02-29T02:00:00.000Z', echo)).toBe('-');
    expect(safeFormatOwnerDateTime('not-a-date', echo)).toBe('-');
    expect(safeFormatOwnerDateTime('', echo)).toBe('-');
    expect(safeFormatOwnerDateTime(undefined, echo)).toBe('-');
    expect(safeFormatOwnerDateTime('2026-11-01T02:00:00.000Z', throwing)).toBe('-');
    expect(safeFormatOwnerDateTime('2026-11-01T02:00:00.000Z', () => 'Invalid Date')).toBe('-');
  });

  it('strips control, bidi, and zero-width characters, normalizes NFD to NFC, and never leaks raw IDs or throws', () => {
    expect(sanitizeOwnerRecorderName(() => 'Chi\u0323\u200B \u202ELan\u0007\uFEFF', RECORDER)).toBe('Chị Lan');
    expect(sanitizeOwnerRecorderName(() => '\u200B\u202E\u2066\u0000   ', RECORDER)).toBe('-');
    expect(sanitizeOwnerRecorderName(() => '', RECORDER)).toBe('-');
    expect(
      sanitizeOwnerRecorderName(() => {
        throw new Error('lookup failed');
      }, RECORDER),
    ).toBe('-');
  });
});

describe('MeetingOwnerDeletion StrictMode mounted DOM hardening (#10755)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.currentOrg = 'org-a';
    state.ownerListCalls = [];
    state.ownerListHandler = null;
    state.ownerDeleteCalls = [];
    state.ownerDeleteHandler = null;
    state.toasts = [];
    state.stepUpMounts = 0;
    state.scopedClient = new QueryClient({
      defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
    });
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    state.scopedClient.clear();
  });

  function mountStrict(locale: 'vi' | 'en' = 'en') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const render = async (node: ReactNode) => {
      await act(async () => {
        root.render(
          <StrictMode>
            <QueryClientProvider client={state.scopedClient}>
              <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
                {node}
              </IntlProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
        await flushMicrotasks();
      });
    };
    return { container, root, render };
  }

  it('guards ConfirmDialog.onConfirm and StepUpPrompt.onVerified with a synchronous lock so rapid double-clicks fire ownerDelete strictly once and disable controls while pending', async () => {
    const page1: MeetingOwnerList = {
      items: [
        sampleItem({ id: MEETING_1, visibility: 'attendees' }),
        sampleItem({ id: MEETING_2, recorderUserId: RECORDER_B, visibility: 'org' }),
      ],
      next: { afterStartedAt: '2026-11-01T02:00:00.000Z', afterId: MEETING_2 },
    };
    const page2: MeetingOwnerList = {
      items: [sampleItem({ id: MEETING_2, recorderUserId: RECORDER_B, visibility: 'org' })],
      next: { afterStartedAt: '2026-10-01T02:00:00.000Z', afterId: MEETING_2 },
    };
    state.ownerListHandler = async (input) => (input && 'afterId' in input ? page2 : page1);

    const firstAttempt = deferred<{ deleted: true }>();
    const retryAttempt = deferred<{ deleted: true }>();
    let callNum = 0;
    state.ownerDeleteHandler = () => {
      callNum += 1;
      return callNum === 1 ? firstAttempt.promise : retryAttempt.promise;
    };

    const mounted = mountStrict('en');
    await mounted.render(<MeetingOwnerDeletion nameOf={() => 'Chị Lan'} orgSlug="org-a" />);
    await waitUntil(() => mounted.container.querySelectorAll('[data-testid="meeting-owner-row"]').length === 2, 'page 1 loaded');

    // Navigate to Page 2 so First, Previous, and Next are all rendered.
    await act(async () => {
      clickNode(mounted.container.querySelector('[data-testid="meeting-owner-next"]'));
    });
    await waitUntil(() => mounted.container.querySelector('[data-testid="meeting-owner-page-indicator"]')?.textContent === 'Page 2', 'page 2 loaded');

    const rowDeleteBtn = mounted.container.querySelectorAll('button').find((b) => b.textContent === 'Delete') ?? null;
    await act(async () => {
      clickNode(rowDeleteBtn);
    });
    const confirmAccept = mounted.container.querySelector('[data-testid="mock-confirm-accept"]');
    expect(confirmAccept).not.toBeNull();

    // Rapid synchronous double-click on ConfirmDialog.onConfirm: strictly ONE RPC!
    await act(async () => {
      clickNode(confirmAccept);
      clickNode(confirmAccept);
      await flushMicrotasks();
    });
    expect(state.ownerDeleteCalls).toHaveLength(1);
    expect(state.ownerDeleteCalls[0]?.meetingId).toBe(MEETING_2);

    // While delete is in flight: pagination buttons (first, prev, next) and row delete trigger are disabled.
    expect(mounted.container.querySelector('[data-testid="meeting-owner-first"]')?.disabled).toBe(true);
    expect(mounted.container.querySelector('[data-testid="meeting-owner-prev"]')?.disabled).toBe(true);
    expect(mounted.container.querySelector('[data-testid="meeting-owner-next"]')?.disabled).toBe(true);
    const pendingRowBtn = mounted.container.querySelectorAll('button').find((b) => b.textContent === 'Delete') ?? null;
    expect(pendingRowBtn?.disabled).toBe(true);

    // Reject with STEP_UP_REQUIRED: lock releases cleanly and StepUpPrompt renders.
    await act(async () => {
      firstAttempt.reject(Object.assign(new Error('step up'), { code: 'STEP_UP_REQUIRED' }));
      await flushMicrotasks();
    });
    await waitUntil(() => mounted.container.querySelector('[data-testid="meeting-owner-step-up"]') !== null, 'step-up shown');

    const verifyBtn = mounted.container.querySelector('[data-testid="mock-step-up-verify"]');
    expect(verifyBtn).not.toBeNull();

    // Rapid synchronous double-click on StepUpPrompt.onVerified: strictly ONE retry RPC!
    await act(async () => {
      clickNode(verifyBtn);
      clickNode(verifyBtn);
      await flushMicrotasks();
    });
    expect(state.ownerDeleteCalls).toHaveLength(2);
    expect(state.ownerDeleteCalls[1]?.meetingId).toBe(MEETING_2);

    // Complete retry cleanly.
    await act(async () => {
      retryAttempt.resolve({ deleted: true });
      await flushMicrotasks();
    });
    await waitUntil(() => state.toasts.some((item) => item.tone === 'success'), 'deleted toast shown');
    expect(mounted.container.querySelector('[data-testid="meeting-owner-step-up"]')).toBeNull();
  });

  it('scopes ownerList cache by orgSlug, resets cursors/filters/modal/step-up on org switch, and suppresses stale in-flight delete toasts and invalidations', async () => {
    const orgAPage1: MeetingOwnerList = {
      items: [sampleItem({ id: MEETING_1, visibility: 'attendees' })],
      next: { afterStartedAt: '2026-11-01T02:00:00.000Z', afterId: MEETING_1 },
    };
    const orgAPage2: MeetingOwnerList = {
      items: [sampleItem({ id: MEETING_2, visibility: 'org' })],
      next: null,
    };
    const orgBPage1: MeetingOwnerList = {
      items: [sampleItem({ id: MEETING_B1, visibility: 'org' })],
      next: null,
    };

    const requestsByOrg: Array<{ org: string; afterId: string | undefined }> = [];
    state.ownerListHandler = async (input) => {
      const afterId = typeof input?.afterId === 'string' ? input.afterId : undefined;
      requestsByOrg.push({ org: state.currentOrg ?? 'none', afterId });
      if (state.currentOrg === 'org-b') return orgBPage1;
      return afterId ? orgAPage2 : orgAPage1;
    };

    const staleOrgADelete = deferred<{ deleted: true }>();
    state.ownerDeleteHandler = () => staleOrgADelete.promise;

    const invalidateSpy = vi.spyOn(state.scopedClient, 'invalidateQueries');

    const mounted = mountStrict('en');
    await mounted.render(<MeetingOwnerDeletion nameOf={() => 'Chị Lan'} orgSlug="org-a" />);
    await waitUntil(() => mounted.container.querySelectorAll('[data-testid="meeting-owner-row"]').length === 1, 'org-a page 1 loaded');

    // Verify queryKey includes { orgSlug: 'org-a' }.
    const orgACacheKeys = state.scopedClient.getQueryCache().getAll().map((q) => q.queryKey);
    expect(orgACacheKeys.some((k) => JSON.stringify(k).includes('"orgSlug":"org-a"'))).toBe(true);

    // Advance to Page 2 and switch visibility filter to 'attendees' (causing filter-empty on Page 2).
    await act(async () => {
      clickNode(mounted.container.querySelector('[data-testid="meeting-owner-next"]'));
    });
    await waitUntil(() => mounted.container.querySelector('[data-testid="meeting-owner-page-indicator"]')?.textContent === 'Page 2', 'org-a page 2 loaded');

    await act(async () => {
      clickNode(mounted.container.querySelector('[data-testid="meeting-owner-filter-attendees"]'));
    });
    expect(mounted.container.querySelector('[data-testid="meeting-owner-filter-empty"]')).not.toBeNull();

    // Keep a non-'all' visibility filter ('org') active while starting Org A's delete so org switch proves filter reset.
    await act(async () => {
      clickNode(mounted.container.querySelector('[data-testid="meeting-owner-filter-org"]'));
    });
    expect(mounted.container.querySelector('[data-testid="meeting-owner-filter-org"]')?.getAttribute('aria-pressed')).toBe('true');
    const deleteBtn = mounted.container.querySelectorAll('button').find((b) => b.textContent === 'Delete') ?? null;
    await act(async () => {
      clickNode(deleteBtn);
    });
    await act(async () => {
      clickNode(mounted.container.querySelector('[data-testid="mock-confirm-accept"]'));
      await flushMicrotasks();
    });
    expect(state.ownerDeleteCalls).toHaveLength(1);

    // Switch org scope from org-a to org-b while Org A delete is still in flight!
    state.currentOrg = 'org-b';
    await mounted.render(<MeetingOwnerDeletion nameOf={() => 'Minh'} orgSlug="org-b" />);
    await waitUntil(() => mounted.container.textContent.includes('Minh'), 'org-b loaded');

    // Org B must query from page 1 (never reusing Org A's cursor), with filter reset to 'all' and no open dialogs.
    const orgBRequests = requestsByOrg.filter((r) => r.org === 'org-b');
    expect(orgBRequests.length).toBeGreaterThan(0);
    expect(orgBRequests.every((r) => r.afterId === undefined)).toBe(true);
    expect(mounted.container.querySelector('[data-testid="meeting-owner-filter-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(mounted.container.querySelector('[data-testid="mock-confirm-dialog"]')).toBeNull();
    expect(mounted.container.querySelector('[data-testid="meeting-owner-step-up"]')).toBeNull();

    // Now resolve the stale Org A delete: must NOT toast or invalidate Org B's queries!
    invalidateSpy.mockClear();
    await act(async () => {
      staleOrgADelete.resolve({ deleted: true });
      await flushMicrotasks();
    });
    expect(state.toasts).toHaveLength(0);
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Also verify switching org resets an open ConfirmDialog and open StepUpPrompt cleanly.
    const stepUpError = Object.assign(new Error('step up'), { code: 'STEP_UP_REQUIRED' });
    state.ownerDeleteHandler = async () => {
      throw stepUpError;
    };
    const orgBDeleteBtn = mounted.container.querySelectorAll('button').find((b) => b.textContent === 'Delete') ?? null;
    await act(async () => {
      clickNode(orgBDeleteBtn);
    });
    expect(mounted.container.querySelector('[data-testid="mock-confirm-dialog"]')).not.toBeNull();
    await act(async () => {
      clickNode(mounted.container.querySelector('[data-testid="mock-confirm-accept"]'));
      await flushMicrotasks();
    });
    await waitUntil(() => mounted.container.querySelector('[data-testid="meeting-owner-step-up"]') !== null, 'org-b step-up visible');

    // Switch to org-c: StepUpPrompt disappears immediately.
    state.currentOrg = 'org-c';
    await mounted.render(<MeetingOwnerDeletion nameOf={() => 'An'} orgSlug="org-c" />);
    expect(mounted.container.querySelector('[data-testid="meeting-owner-step-up"]')).toBeNull();
    expect(mounted.container.querySelector('[data-testid="mock-confirm-dialog"]')).toBeNull();
  });

  it('suppresses late delete settlements when orgSlug prop is omitted and getCurrentOrg() switches', async () => {
    state.currentOrg = 'org-a';
    state.ownerListHandler = async () => ({ items: [sampleItem()], next: null });
    const pendingDelete = deferred<{ deleted: true }>();
    state.ownerDeleteHandler = () => pendingDelete.promise;
    const invalidateSpy = vi.spyOn(state.scopedClient, 'invalidateQueries');

    const mounted = mountStrict('en');
    await mounted.render(<MeetingOwnerDeletion nameOf={() => 'Chị Lan'} />);
    await waitUntil(() => mounted.container.querySelectorAll('[data-testid="meeting-owner-row"]').length === 1, 'loaded');

    const deleteBtn = mounted.container.querySelectorAll('button').find((b) => b.textContent === 'Delete') ?? null;
    await act(async () => {
      clickNode(deleteBtn);
    });
    await act(async () => {
      clickNode(mounted.container.querySelector('[data-testid="mock-confirm-accept"]'));
      await flushMicrotasks();
    });

    // Global org switches before settlement (even before re-render).
    state.currentOrg = 'org-b';
    invalidateSpy.mockClear();
    await act(async () => {
      pendingDelete.resolve({ deleted: true });
      await flushMicrotasks();
    });
    expect(state.toasts).toHaveLength(0);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('invalidates only orpc.meetings.ownerList.key() on successful delete (never unrelated meetings queries) and disables pagination while fetching', async () => {
    const page2Fetch = deferred<MeetingOwnerList>();
    state.ownerListHandler = (input) =>
      input && 'afterId' in input
        ? page2Fetch.promise
        : Promise.resolve({
            items: [sampleItem({ id: MEETING_1 })],
            next: { afterStartedAt: '2026-11-01T02:00:00.000Z', afterId: MEETING_1 },
          });
    state.ownerDeleteHandler = async () => ({ deleted: true });

    // Seed an unrelated meetings query to prove it is not invalidated.
    state.scopedClient.setQueryData(['meetings', 'list'], { items: ['unrelated'] });
    const invalidateSpy = vi.spyOn(state.scopedClient, 'invalidateQueries');

    const mounted = mountStrict('en');
    await mounted.render(<MeetingOwnerDeletion nameOf={() => 'Chị Lan'} orgSlug="org-a" />);
    await waitUntil(() => mounted.container.querySelectorAll('[data-testid="meeting-owner-row"]').length === 1, 'loaded');

    const deleteBtn = mounted.container.querySelectorAll('button').find((b) => b.textContent === 'Delete') ?? null;
    await act(async () => {
      clickNode(deleteBtn);
    });
    await act(async () => {
      clickNode(mounted.container.querySelector('[data-testid="mock-confirm-accept"]'));
      await flushMicrotasks();
    });
    await waitUntil(() => state.toasts.some((item) => item.tone === 'success'), 'deleted toast');

    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'ownerList'] });
    expect(state.scopedClient.getQueryState(['meetings', 'list'])?.isInvalidated).toBe(false);

    // Click Next: while Page 2 is fetching, First and Previous buttons are disabled.
    await act(async () => {
      clickNode(mounted.container.querySelector('[data-testid="meeting-owner-next"]'));
      await flushMicrotasks();
    });
    expect(mounted.container.querySelector('[data-testid="meeting-owner-first"]')?.disabled).toBe(true);
    expect(mounted.container.querySelector('[data-testid="meeting-owner-prev"]')?.disabled).toBe(true);

    await act(async () => {
      page2Fetch.resolve({ items: [], next: null });
      await flushMicrotasks();
    });
    await waitUntil(() => mounted.container.querySelector('[data-testid="meeting-owner-first"]')?.disabled === false, 'pagination re-enabled');
  });

  it('renders safe date fallbacks and sanitized recorder names in table rows and ConfirmDialog without leaking IDs or throwing', async () => {
    const malformedItem = sampleItem({
      id: MEETING_1,
      recorderUserId: RECORDER,
      startedAt: 'not-a-date',
      audioRetentionDate: '2026-02-30',
      videoRetentionDate: '2026-13-45',
      textRetentionDate: 'bad-date',
    });
    const throwingItem = sampleItem({
      id: MEETING_2,
      recorderUserId: RECORDER_B,
      startedAt: '2026-02-29T02:00:00.000Z',
      audioRetentionDate: '2027-02-01',
      videoRetentionDate: null,
      textRetentionDate: null,
    });
    state.ownerListHandler = async () => ({ items: [malformedItem, throwingItem], next: null });

    const mounted = mountStrict('en');
    await mounted.render(
      <MeetingOwnerDeletion
        orgSlug="org-a"
        nameOf={(id) => {
          if (id === RECORDER) return 'Chi\u0323\u200B \u202ELan\u0007';
          throw new Error('broken member map');
        }}
      />,
    );
    await waitUntil(() => mounted.container.querySelectorAll('[data-testid="meeting-owner-row"]').length === 2, 'malformed rows rendered');

    const rows = mounted.container.querySelectorAll('[data-testid="meeting-owner-row"]');
    expect(rows[0]?.textContent).toContain('Chị Lan');
    expect(rows[0]?.textContent).not.toContain('\u200B');
    expect(rows[0]?.textContent).not.toContain('\u202E');
    expect(rows[0]?.textContent).not.toContain('Invalid Date');
    expect(rows[0]?.textContent).toContain('Audio: -');
    expect(rows[0]?.textContent).toContain('Video: -');
    expect(rows[0]?.textContent).toContain('Text: -');

    // Second row's nameOf throws: falls back to '-' and never leaks raw RECORDER_B UUID.
    expect(rows[1]?.textContent).not.toContain(RECORDER_B);
    expect(rows[1]?.textContent).not.toContain('Invalid Date');

    // Open ConfirmDialog for row 1: description uses safe date '-' and sanitized 'Chị Lan'.
    const deleteBtns = mounted.container.querySelectorAll('button').filter((b) => b.textContent === 'Delete');
    await act(async () => {
      clickNode(deleteBtns[0] ?? null);
    });
    const dialogDesc = mounted.container.querySelector('[data-testid="mock-confirm-description"]')?.textContent ?? '';
    expect(dialogDesc).toContain('Chị Lan');
    expect(dialogDesc).not.toContain('\u202E');
    expect(dialogDesc).not.toContain('Invalid Date');
  });

  it('uses unique useId() heading IDs, polite aria-live on filter-empty, type="button" on all non-submit buttons, and 44px mobile tap targets (min-h-11 sm:min-h-9)', async () => {
    state.ownerListHandler = async () => ({
      items: [sampleItem({ id: MEETING_1, visibility: 'attendees' })],
      next: { afterStartedAt: '2026-11-01T02:00:00.000Z', afterId: MEETING_1 },
    });

    const mounted = mountStrict('en');
    await mounted.render(
      <div>
        <MeetingOwnerDeletion nameOf={() => 'Lan'} orgSlug="org-a" />
        <MeetingOwnerDeletion nameOf={() => 'Minh'} orgSlug="org-b" />
      </div>,
    );
    await waitUntil(() => mounted.container.querySelectorAll('[data-testid="meeting-owner-row"]').length === 2, 'both instances loaded');

    // Two mounted instances must have distinct useId() heading IDs linked via aria-labelledby (never hardcoded).
    const sections = mounted.container.querySelectorAll('[data-testid="meeting-owner-deletion"]');
    expect(sections).toHaveLength(2);
    const id1 = sections[0]?.getAttribute('aria-labelledby');
    const id2 = sections[1]?.getAttribute('aria-labelledby');
    expect(id1).toBeTruthy();
    expect(id2).toBeTruthy();
    expect(id1).not.toBe('meeting-owner-deletion');
    expect(id1).not.toBe(id2);
    expect(sections[0]?.querySelector('h2')?.id).toBe(id1);
    expect(sections[1]?.querySelector('h2')?.id).toBe(id2);

    // Every non-submit button inside the first instance has explicit type="button" and min-h-11 sm:min-h-9 tap targets.
    const firstSectionButtons = sections[0]?.querySelectorAll('button') ?? [];
    expect(firstSectionButtons.length).toBeGreaterThanOrEqual(5);
    for (const btn of firstSectionButtons) {
      expect(btn.getAttribute('type')).toBe('button');
      expect(btn.className).toContain('min-h-11');
      expect(btn.className).toContain('sm:min-h-9');
    }

    // Trigger empty visibility filter ('org') on first instance: verify role="status" and aria-live="polite".
    const orgFilterBtn = sections[0]?.querySelector('[data-testid="meeting-owner-filter-org"]') ?? null;
    await act(async () => {
      clickNode(orgFilterBtn);
    });
    const filterEmpty = sections[0]?.querySelector('[data-testid="meeting-owner-filter-empty"]');
    expect(filterEmpty).not.toBeNull();
    expect(filterEmpty?.getAttribute('role')).toBe('status');
    expect(filterEmpty?.getAttribute('aria-live')).toBe('polite');
  });
});
