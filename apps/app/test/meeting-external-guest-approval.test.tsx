// SPDX-License-Identifier: AGPL-3.0-only
// 1-tap human approval card for sending post-meeting summary emails to linked external guests (#13619).
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { FollowupDraft } from '@ludy/kernel-contract';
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

function makeDraft(recipients: FollowupDraft['recipients'], stage: 'published' | 'draft' = 'published'): FollowupDraft {
  return {
    meetingId: MEETING_ID,
    stage,
    language: 'vi',
    factsKey: 'f'.repeat(64),
    facts: {
      title: 'Họp khách hàng',
      date: '2026-12-29',
      summary: 'Tóm tắt ngắn gọn',
      decisions: ['Chốt tiến độ'],
      items: [],
    },
    words: {
      subject: 'Tóm tắt cuộc họp 29/12/2026',
      greeting: 'Xin chào,',
      lead: 'Cảm ơn bạn đã dành thời gian cho cuộc họp.',
      closing: 'Cảm ơn bạn.',
    },
    recipients,
    sendsLeftMeeting: 3,
    sendsLeftMember: 20,
    availableVersions: [],
  };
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
  it('renders nothing when there are no unsent external guests', () => {
    const internalOnly = makeDraft([
      { email: 'colleague@acme.vn', name: 'Lan', kind: 'attendee', external: false, alreadySent: false },
      { email: 'client@partner.vn', name: 'Khách đã gửi', kind: 'contact', external: true, alreadySent: true },
    ]);
    expect(render(internalOnly)).toBe('');
  });

  it('surfaces unsent external guests with clear badges and a 44px 1-tap human approval button', () => {
    const withGuests = makeDraft([
      { email: 'colleague@acme.vn', name: 'Lan', kind: 'attendee', external: false, alreadySent: false },
      { email: 'client@partner.vn', name: 'Anh Minh', kind: 'contact', external: true, alreadySent: false },
      { email: 'lead@vendor.vn', name: 'Chị Hoa', kind: 'contact', external: true, alreadySent: false },
    ]);
    const html = render(withGuests, 'vi');
    expect(html).toContain('data-testid="meeting-external-guest-approval"');
    expect(html).toContain('data-testid="external-guest-approve-send"');
    expect(html).toContain('min-h-11');
    expect(html).toContain('Anh Minh (client@partner.vn)');
    expect(html).toContain('Chị Hoa (lead@vendor.vn)');
    expect(html).not.toContain('colleague@acme.vn');
    expect(html).toContain('2 khách ngoài');
  });
});
