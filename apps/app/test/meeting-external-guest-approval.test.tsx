// SPDX-License-Identifier: AGPL-3.0-only
// 1-tap human approval card for sending post-meeting summary emails to linked external guests (#13619).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { zFollowupDraft, type FollowupDraft } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  draftFetcher: null as (() => Promise<FollowupDraft>) | null,
  sendCalls: [] as Array<Record<string, unknown>>,
  sendImpl: null as ((input: Record<string, unknown>) => Promise<{ queued: number; suppressed?: number }>) | null,
}));

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      id,
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: {
      id?: string;
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (checked: boolean) => void;
      [k: string]: unknown;
    }) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        id,
        'aria-checked': Boolean(checked),
        disabled,
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: () => (state.draftFetcher ? state.draftFetcher() : Promise.reject(new Error('not fetched'))),
          });
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      meetings: {
        followup: {
          send: async (input: Record<string, unknown>) => {
            state.sendCalls.push(input);
            if (!state.sendImpl) throw new Error('no sendImpl');
            return state.sendImpl(input);
          },
        },
      },
    },
    queryClient: state.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const { MeetingExternalGuestApproval } = await import('../src/components/meeting-external-guest-approval.tsx');

const MEETING_ID = '0b7e7c5e-1d3a-4c7e-9d0a-6a1f3f0a9b11';
const ID_1 = '11111111-1111-4111-8111-111111111111';
const ID_2 = '22222222-2222-4222-8222-222222222222';
const ID_3 = '33333333-3333-4333-8333-333333333333';
const ID_4 = '44444444-4444-4444-8444-444444444444';

function makeDraft(
  recipients: FollowupDraft['recipients'],
  opts: { stage?: 'published' | 'draft'; sendsLeft?: number; factsKey?: string; summary?: string } = {},
): FollowupDraft {
  return zFollowupDraft.parse({
    meetingId: MEETING_ID,
    lang: 'vi',
    org: 'Công ty Mẫu',
    stage: opts.stage ?? 'published',
    factsKey: opts.factsKey ?? 'f'.repeat(64),
    facts: {
      summary: opts.summary ?? 'Tóm tắt ngắn gọn về tiến độ bàn giao.',
      decisions: ['Chốt tiến độ tuần sau'],
      items: [{ title: 'Gửi hợp đồng', who: 'Hà', when: 'thứ sáu' }],
    },
    words: {
      subject: 'Tóm tắt cuộc họp 29/12/2026',
      greeting: 'Xin chào,',
      lead: 'Cảm ơn bạn đã dành thời gian cho cuộc họp.',
      closing: 'Cảm ơn bạn.',
    },
    recipients,
    sendsLeft: opts.sendsLeft ?? 3,
    availableVersions: [],
  });
}

function render(draft: FollowupDraft, locale: 'vi' | 'en' = 'vi'): string {
  state.qc.clear();
  state.qc.setQueryData(['meetings', 'followup', 'draft'], draft);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <MeetingExternalGuestApproval meetingId={MEETING_ID} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

async function clickNode(node: FakeDomNode | null): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    await Promise.resolve();
    await Promise.resolve();
  });
}

const domHarness = createScopedDomHarness();

afterEach(async () => {
  state.draftFetcher = null;
  state.sendCalls.length = 0;
  state.sendImpl = null;
  await domHarness.teardownScopedDom();
});

describe('MeetingExternalGuestApproval (#13619)', () => {
  it('renders nothing when there are no unsent linked external party contacts', () => {
    const noEligible = makeDraft([
      { id: ID_1, email: 'colleague@example.com', name: 'Lan', kind: 'attendee', external: false, alreadySent: false },
      { id: ID_2, email: 'outsider-reader@example.org', name: 'Khách reader', kind: 'attendee', external: true, alreadySent: false },
      { id: ID_3, email: 'client@example.net', name: 'Khách đã gửi', kind: 'party', external: true, alreadySent: true },
    ]);
    expect(render(noEligible)).toBe('');
  });

  it('surfaces unsent linked external party contacts with preview and 44px 1-tap button on published minutes', () => {
    const withGuests = makeDraft([
      { id: ID_1, email: 'colleague@example.com', name: 'Lan', kind: 'attendee', external: false, alreadySent: false },
      { id: ID_2, email: 'outsider-reader@example.org', name: 'Khách reader', kind: 'attendee', external: true, alreadySent: false },
      { id: ID_3, email: 'client@example.net', name: 'Anh Minh', kind: 'party', external: true, alreadySent: false },
      { id: ID_4, email: 'lead@example.org', name: 'Chị Hoa', kind: 'party', external: true, alreadySent: false },
    ]);
    const html = render(withGuests, 'vi');
    expect(html).toContain('data-testid="meeting-external-guest-approval"');
    expect(html).toContain('data-testid="external-guest-email-preview"');
    expect(html).toContain('data-testid="external-guest-preview-toggle"');
    expect(html).toContain('Tóm tắt cuộc họp 29/12/2026');
    expect(html).toContain('data-testid="external-guest-approve-send"');
    expect(html).toContain('min-h-11');
    expect(html).toContain('Anh Minh (client@example.net)');
    expect(html).toContain('Chị Hoa (lead@example.org)');
    expect(html).not.toContain('colleague@example.com');
    expect(html).not.toContain('outsider-reader@example.org');
    expect(html).not.toContain('external-guest-confirm-unpublished');
    expect(html).toContain('2 khách ngoài');
  });

  it('requires explicit unpublished confirmation checkbox and disables send until checked when stage is draft', () => {
    const draftStage = makeDraft(
      [{ id: ID_3, email: 'client@example.net', name: 'Anh Minh', kind: 'party', external: true, alreadySent: false }],
      { stage: 'draft', sendsLeft: 3 },
    );
    const html = render(draftStage, 'vi');
    expect(html).toContain('data-testid="external-guest-confirm-unpublished"');
    expect(html).toMatch(/disabled=""[^>]*data-testid="external-guest-approve-send"/);
  });

  it('disables send button and shows limit note when sendsLeft is 0', () => {
    const exhausted = makeDraft(
      [{ id: ID_3, email: 'client@example.net', name: 'Anh Minh', kind: 'party', external: true, alreadySent: false }],
      { stage: 'published', sendsLeft: 0 },
    );
    const html = render(exhausted, 'vi');
    expect(html).toMatch(/disabled=""[^>]*data-testid="external-guest-approve-send"/);
    expect(html).toContain('hết lượt gửi email');
  });

  it('recovers cleanly from STALE_FOLLOWUP (draft -> publish) by refetching the published draft and sending on the next tap', async () => {
    const draftGuest = [{ id: ID_3, email: 'client@example.net', name: 'Anh Minh', kind: 'party' as const, external: true, alreadySent: false }];
    let currentDraft = makeDraft(draftGuest, { stage: 'draft', factsKey: 'a'.repeat(64), summary: 'Bản nháp cũ' });
    state.qc.clear();
    state.draftFetcher = async () => currentDraft;
    state.sendImpl = async (input) => {
      if (input.stage === 'draft') {
        currentDraft = makeDraft(draftGuest, { stage: 'published', factsKey: 'b'.repeat(64), summary: 'Biên bản đã xuất bản' });
        const err = new Error('Stale') as Error & { code: string };
        err.code = 'STALE_FOLLOWUP';
        throw err;
      }
      currentDraft = makeDraft(
        [{ ...draftGuest[0]!, alreadySent: true }],
        { stage: 'published', factsKey: 'b'.repeat(64), summary: 'Biên bản đã xuất bản' },
      );
      return { queued: 1 };
    };

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="UTC">
            <MeetingExternalGuestApproval meetingId={MEETING_ID} />
          </IntlProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Initially draft stage: confirm checkbox present, send button disabled until checked.
    const checkbox = byTestId(container, 'external-guest-confirm-unpublished');
    expect(checkbox).not.toBeNull();
    const sendBtn1 = byTestId(container, 'external-guest-approve-send');
    expect(sendBtn1?.disabled).toBe(true);

    // Tick confirmUnpublished, then click Approve -> hits STALE_FOLLOWUP and automatically refetches published draft.
    await clickNode(checkbox);
    expect(byTestId(container, 'external-guest-approve-send')?.disabled).toBe(false);

    await clickNode(byTestId(container, 'external-guest-approve-send'));

    expect(state.sendCalls).toHaveLength(1);
    expect(state.sendCalls[0]).toMatchObject({ stage: 'draft', factsKey: 'a'.repeat(64), confirmUnpublished: true, confirmedOutsiders: [] });
    // After STALE_FOLLOWUP refetch, published draft is active (no unpublished checkbox) and stale notice is shown.
    expect(byTestId(container, 'external-guest-confirm-unpublished')).toBeNull();
    expect(byTestId(container, 'external-guest-stale-notice')).not.toBeNull();

    // Second tap approves the published version with a rotated idempotencyKey and confirmUnpublished: false.
    await clickNode(byTestId(container, 'external-guest-approve-send'));

    expect(state.sendCalls).toHaveLength(2);
    expect(state.sendCalls[1]).toMatchObject({ stage: 'published', factsKey: 'b'.repeat(64), confirmUnpublished: false, confirmedOutsiders: [] });
    expect(state.sendCalls[1]?.idempotencyKey).not.toBe(state.sendCalls[0]?.idempotencyKey);
    expect(byTestId(container, 'external-guest-sent-status')).not.toBeNull();
  });

  it('reports suppressed recipients as blocked instead of success and prevents retry loops (#13694)', async () => {
    const guest = { id: ID_3, email: 'blocked@example.net', name: 'Khách chặn', kind: 'party' as const, external: true, alreadySent: false };
    state.qc.clear();
    state.draftFetcher = async () => makeDraft([guest], { stage: 'published', factsKey: 'c'.repeat(64) });
    state.sendImpl = async () => ({ queued: 0, suppressed: 1 });

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="UTC">
            <MeetingExternalGuestApproval meetingId={MEETING_ID} />
          </IntlProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    await clickNode(byTestId(container, 'external-guest-approve-send'));
    expect(state.sendCalls).toHaveLength(1);
    expect(byTestId(container, 'external-guest-sent-status')).toBeNull();
    expect(byTestId(container, 'external-guest-suppressed-status')?.textContent).toContain('1 địa chỉ khách ngoài');
    expect(byTestId(container, 'external-guest-approve-send')?.disabled).toBe(true);
  });

  it('keeps partial suppression warning visible and blocks retrying the suppressed guest after refetch (#13694)', async () => {
    const guestOk = { id: ID_3, email: 'ok@example.net', name: 'Khách OK', kind: 'party' as const, external: true, alreadySent: false };
    const guestBlocked = { id: ID_4, email: 'blocked@example.net', name: 'Khách chặn', kind: 'party' as const, external: true, alreadySent: false };
    let currentDraft = makeDraft([guestOk, guestBlocked], { stage: 'published', factsKey: 'd'.repeat(64) });
    state.qc.clear();
    state.draftFetcher = async () => currentDraft;
    state.sendImpl = async () => {
      currentDraft = makeDraft([{ ...guestOk, alreadySent: true }, guestBlocked], { stage: 'published', factsKey: 'd'.repeat(64) });
      return { queued: 1, suppressed: 1 };
    };

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="UTC">
            <MeetingExternalGuestApproval meetingId={MEETING_ID} />
          </IntlProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    await clickNode(byTestId(container, 'external-guest-approve-send'));
    expect(state.sendCalls).toHaveLength(1);
    expect(byTestId(container, 'external-guest-sent-status')).toBeNull();
    const statusText = byTestId(container, 'external-guest-suppressed-status')?.textContent ?? '';
    expect(statusText).toContain('1 khách ngoài');
    expect(statusText).toContain('1 địa chỉ');
    expect(byTestId(container, 'external-guest-approve-send')?.disabled).toBe(true);
  });

  it('hides cleanly instead of rendering a 0-guest card when minutes change after all guests are sent (#13694)', async () => {
    const guest = { id: ID_3, email: 'ok@example.net', name: 'Khách OK', kind: 'party' as const, external: true, alreadySent: false };
    let currentDraft = makeDraft([guest], { stage: 'published', factsKey: 'e'.repeat(64) });
    state.qc.clear();
    state.draftFetcher = async () => currentDraft;
    state.sendImpl = async () => {
      currentDraft = makeDraft([{ ...guest, alreadySent: true }], { stage: 'published', factsKey: 'e'.repeat(64) });
      return { queued: 1, suppressed: 0 };
    };

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="UTC">
            <MeetingExternalGuestApproval meetingId={MEETING_ID} />
          </IntlProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    await clickNode(byTestId(container, 'external-guest-approve-send'));
    expect(byTestId(container, 'external-guest-sent-status')).not.toBeNull();

    // Minutes updated (new factsKey) with zero unsent guests left: hide the card instead of rendering 0-guest button.
    await act(async () => {
      state.qc.setQueryData(
        ['meetings', 'followup', 'draft'],
        makeDraft([{ ...guest, alreadySent: true }], { stage: 'published', factsKey: 'f'.repeat(64) }),
      );
      await Promise.resolve();
    });
    expect(byTestId(container, 'meeting-external-guest-approval')).toBeNull();
  });
});
