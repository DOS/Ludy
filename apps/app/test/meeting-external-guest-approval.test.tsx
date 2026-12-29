// SPDX-License-Identifier: AGPL-3.0-only
// 1-tap human approval card for sending post-meeting summary emails to linked external guests (#13619).
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { zFollowupDraft, type FollowupDraft } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

const state = vi.hoisted(() => ({ qc: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: {}, queryClient: state.qc, errorMessage: (e: unknown) => String(e) };
});

const { MeetingExternalGuestApproval } = await import('../src/components/meeting-external-guest-approval.tsx');

const MEETING_ID = '0b7e7c5e-1d3a-4c7e-9d0a-6a1f3f0a9b11';
const ID_1 = '11111111-1111-4111-8111-111111111111';
const ID_2 = '22222222-2222-4222-8222-222222222222';
const ID_3 = '33333333-3333-4333-8333-333333333333';
const ID_4 = '44444444-4444-4444-8444-444444444444';

function makeDraft(
  recipients: FollowupDraft['recipients'],
  opts: { stage?: 'published' | 'draft'; sendsLeft?: number } = {},
): FollowupDraft {
  return zFollowupDraft.parse({
    meetingId: MEETING_ID,
    lang: 'vi',
    org: 'Công ty Mẫu',
    stage: opts.stage ?? 'published',
    factsKey: 'f'.repeat(64),
    facts: {
      summary: 'Tóm tắt ngắn gọn về tiến độ bàn giao.',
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
});
