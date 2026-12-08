// SPDX-License-Identifier: AGPL-3.0-only
// "Khách đã trả lời thư theo dõi" (Meetings #6102): the recorder's panel under the follow-up button, rendered on the server with an answer given. It says how many recipients answered, lists each
// with the day and a link to the thread in Hộp thư (only when the Inbox app is installed), counts replies whose sender was not verified in one line, says the rule in one line when nobody has
// answered, never shows a reply text, and shows nothing before the answer is there or when no follow-up mail has gone out.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FOLLOWUP_REPLY_ITEMS_MAX, type FollowupReplies, type FollowupReplyCheckAnswer, type FollowupReplyStatus } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const modules = vi.hoisted(() => ({ installed: ['kernel', 'social'] as string[] }));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
    Link: ({
      children,
      to,
      params,
      search,
      'data-testid': testId,
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
      'data-testid'?: string | undefined;
    }) =>
      createElement(
        'a',
        {
          href: `${to.replace(/\$(\w+)/g, (_match, name: string) => params?.[name] ?? '')}${search ? `?c=${search.c}` : ''}`,
          ...(testId ? { 'data-testid': testId } : {}),
        },
        children,
      ),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: String };
});

vi.mock('../src/lib/org-modules.ts', async (importOriginal) => ({ ...(await importOriginal<object>()), installedModules: () => modules.installed }));

const { FollowupRepliesPanel, MeetingFollowupReplies } = await import('../src/components/meeting-followup-replies.tsx');

const MEETING = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const THREAD = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c';
const ONE_REPLY: FollowupReplies = {
  meetingId: MEETING,
  recipients: [
    { address: 'lan@example.test', repliedAt: '2026-12-01T09:30:00.000Z', conversationId: THREAD },
    { address: 'minh@example.test', repliedAt: null, conversationId: null },
  ],
  unverified: 0,
  inboxAccess: true,
};

function panel(
  replies: FollowupReplies,
  locale: 'en' | 'vi' = 'en',
  extra?: { replyStatus?: FollowupReplyStatus; vyAnswer?: FollowupReplyCheckAnswer },
) {
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <FollowupRepliesPanel replies={replies} initialReplyStatus={extra?.replyStatus} initialVyAnswer={extra?.vyAnswer} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('MeetingFollowupReplies', () => {
  beforeEach(() => {
    modules.installed = ['kernel', 'social'];
  });

  it('says how many answered, lists each recipient with the day, and links only the answer to its Inbox thread', () => {
    const html = panel(ONE_REPLY);
    expect(html).toContain('Customers who answered the follow-up email');
    expect(html).toContain('1 of 2 recipients answered.');
    expect(html).toContain('lan@example.test');
    expect(html).toContain('minh@example.test');
    expect(html).toContain('Answered on');
    expect(html).toContain('No reply seen yet');
    expect(html).toContain(`href="/o/acme/social/inbox?c=${THREAD}"`);
    // The Link stand-in keeps only the href, so the links are counted by where they lead.
    expect(html.match(/href="\/o\/acme\/social\/inbox/g)).toHaveLength(1);
    // Someone answered: the note about what is counted, not the rule for when nobody did.
    expect(html).toContain('Only mail from the exact address');
    expect(html).not.toContain('Ludy only sees replies sent to');
    expect(html).not.toContain('followup-replies-unverified');
  });

  it('is written in Vietnamese with the same facts', () => {
    const html = panel(ONE_REPLY, 'vi');
    expect(html).toContain('Khách đã trả lời thư theo dõi');
    expect(html).toContain('1 trong 2 người nhận đã trả lời.');
    expect(html).toContain('Chưa thấy trả lời');
    expect(html).toContain('Mở thư trả lời trong Hộp thư');
  });

  it('without the Inbox app the answer is shown and no link is made', () => {
    modules.installed = ['kernel'];
    const html = panel(ONE_REPLY);
    expect(html).toContain('Answered on');
    expect(html).not.toContain('/social/inbox');
  });

  it('when nobody answered it says in one line what Ludy can and cannot see, and counts replies whose sender was not verified', () => {
    const html = panel({ meetingId: MEETING, recipients: [{ address: 'lan@example.test', repliedAt: null, conversationId: null }], unverified: 2, inboxAccess: true });
    expect(html).toContain('0 of 1 recipients answered.');
    expect(html).toContain('Ludy only sees replies sent to the company');
    expect(html).toContain('straight to you is not seen');
    expect(html).toContain('2 replies could not be matched to a verified sender, so they are not counted.');
    expect(html).not.toContain('/social/inbox');
    expect(html).not.toContain('Only mail from the exact address');
  });

  it('says it cannot show who answered when the recorder may not read the Inbox, and lists no recipient or count', () => {
    for (const locale of ['en', 'vi'] as const) {
      const html = panel({ meetingId: MEETING, recipients: [{ address: 'lan@example.test', repliedAt: null, conversationId: null }], unverified: 0, inboxAccess: false }, locale);
      expect(html).toContain('followup-replies-no-access');
      expect(html).not.toContain('lan@example.test');
      expect(html).not.toContain('followup-replies-summary');
      expect(html).not.toContain('followup-replies-note');
    }
  });

  it('shows nothing before the answer is there', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client.current}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <MeetingFollowupReplies meetingId={MEETING} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).toBe('');
  });

  it('has no dash in either language of its copy', () => {
    for (const locale of ['en', 'vi'] as const) {
      const html = panel({ ...ONE_REPLY, unverified: 1 }, locale);
      expect(html).not.toMatch(/[–—]/);
    }
  });

  it('shows Vy trigger when replies exist and enabled, autoDraftOff hint when disabled by org setting, and hides when AI off or no replies (#6299)', () => {
    const enabledHtml = panel(ONE_REPLY, 'en', { replyStatus: { meetingId: MEETING, enabled: true, reason: null } });
    expect(enabledHtml).toContain('followup-replies-vy-button');
    expect(enabledHtml).toContain('Ask Vy to check replies per action item');

    const autoDraftOffHtml = panel(ONE_REPLY, 'vi', { replyStatus: { meetingId: MEETING, enabled: false, reason: 'auto_draft_off' } });
    expect(autoDraftOffHtml).toContain('followup-replies-vy-auto-draft-off');
    expect(autoDraftOffHtml).not.toContain('followup-replies-vy-button');

    // The member's Vy right, a kill switch and a spent budget say why there is no button (#7197).
    for (const reason of ['forbidden', 'paused', 'budget'] as const) {
      const html = panel(ONE_REPLY, 'en', { replyStatus: { meetingId: MEETING, enabled: false, reason } });
      expect(html).toContain('followup-replies-vy-unavailable');
      expect(html).toContain(en.meetings.followupReplies.vy.unavailable[reason]);
      expect(html).not.toContain('followup-replies-vy-button');
    }

    const aiOffHtml = panel(ONE_REPLY, 'en', { replyStatus: { meetingId: MEETING, enabled: false, reason: 'off' } });
    expect(aiOffHtml).not.toContain('followup-replies-vy-button');
    expect(aiOffHtml).not.toContain('followup-replies-vy-auto-draft-off');
    expect(aiOffHtml).not.toContain('followup-replies-vy-unavailable');

    const noRepliesHtml = panel(
      { meetingId: MEETING, recipients: [{ address: 'lan@example.test', repliedAt: null, conversationId: null }], unverified: 0, inboxAccess: true },
      'en',
      { replyStatus: { meetingId: MEETING, enabled: true, reason: null } },
    );
    expect(noRepliesHtml).not.toContain('followup-replies-vy-button');
  });

  it('renders checked confirmed, disputed, and no_word items with verbatim quote and Inbox link in en and vi (#6299)', () => {
    const vyAnswer: FollowupReplyCheckAnswer = {
      state: 'checked',
      errorCode: null,
      dropped: 1,
      items: [
        {
          itemId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a01',
          title: 'Send final contract',
          status: 'confirmed',
          quote: 'Contract looks good, send it over.',
          address: 'lan@example.test',
          conversationId: THREAD,
          repliedAt: '2026-12-01T09:30:00.000Z',
        },
        {
          itemId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a02',
          title: 'Schedule delivery next Tuesday',
          status: 'disputed',
          quote: 'Please push delivery to Friday instead.',
          address: 'lan@example.test',
          conversationId: THREAD,
          repliedAt: '2026-12-01T09:30:00.000Z',
        },
        {
          itemId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a03',
          title: 'Confirm price appendix',
          status: 'no_word',
          quote: null,
          address: null,
          conversationId: null,
          repliedAt: null,
        },
      ],
    };
    const enHtml = panel(ONE_REPLY, 'en', { replyStatus: { meetingId: MEETING, enabled: true, reason: null }, vyAnswer });
    expect(enHtml).toContain('followup-replies-vy-results');
    expect(enHtml).toContain('Confirmed');
    expect(enHtml).toContain('Needs review');
    expect(enHtml).toContain('No word yet');
    expect(enHtml).toContain('Contract looks good, send it over.');
    expect(enHtml).toContain('Please push delivery to Friday instead.');
    expect(enHtml).toContain('Dropped 1 quote that did not match');
    expect(enHtml).toContain('followup-replies-vy-open');
    expect(enHtml).not.toMatch(/[–—]/);

    const viHtml = panel(ONE_REPLY, 'vi', { replyStatus: { meetingId: MEETING, enabled: true, reason: null }, vyAnswer });
    expect(viHtml).toContain('Khách xác nhận');
    expect(viHtml).toContain('Cần xem lại');
    expect(viHtml).toContain('Chưa nhắc tới');
    expect(viHtml).toContain('Đã bỏ qua 1 trích dẫn');
    expect(viHtml).not.toMatch(/[–—]/);
  });

  // #7509, #7511: the check reads the newest replies and the first FOLLOWUP_REPLY_ITEMS_MAX items; when the caps left some out the panel says so on both checked and none states, and says nothing when they did not.
  it('says how many action items and replies the caps left out on checked and none states, and nothing when none was left out (#7509, #7511)', () => {
    const checked = (extra: Partial<FollowupReplyCheckAnswer>): FollowupReplyCheckAnswer => ({
      state: 'checked',
      errorCode: null,
      dropped: 0,
      items: [{ itemId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a03', title: 'Confirm price appendix', status: 'no_word', quote: null, address: null, conversationId: null, repliedAt: null }],
      ...extra,
    });
    const none = (extra: Partial<FollowupReplyCheckAnswer>): FollowupReplyCheckAnswer => ({
      state: 'none',
      errorCode: null,
      dropped: 0,
      items: [],
      ...extra,
    });
    const status = { replyStatus: { meetingId: MEETING, enabled: true, reason: null } } as const;
    const enHtml = panel(ONE_REPLY, 'en', { ...status, vyAnswer: checked({ itemsCut: 3, repliesCut: 2 }) });
    expect(enHtml).toContain('followup-replies-vy-items-cut');
    expect(enHtml).toContain(`3 more action items beyond the first ${FOLLOWUP_REPLY_ITEMS_MAX} were not checked.`);
    expect(enHtml).toContain('followup-replies-vy-replies-cut');
    expect(enHtml).toContain('2 older replies were not read');
    const viHtml = panel(ONE_REPLY, 'vi', { ...status, vyAnswer: checked({ itemsCut: 1, repliesCut: 4 }) });
    expect(viHtml).toContain(`Còn 1 việc sau ${FOLLOWUP_REPLY_ITEMS_MAX} việc đầu chưa được đối chiếu.`);
    expect(viHtml).toContain('Còn 4 thư cũ hơn chưa được đọc');
    expect(viHtml).not.toMatch(/[–—]/);
    const plain = panel(ONE_REPLY, 'en', { ...status, vyAnswer: checked({}) });
    expect(plain).toContain('followup-replies-vy-results');
    expect(plain).not.toContain('followup-replies-vy-items-cut');
    expect(plain).not.toContain('followup-replies-vy-replies-cut');

    // Also shown on state === 'none' inside the status block when caps hid items or replies (#7511).
    const noneEn = panel(ONE_REPLY, 'en', { ...status, vyAnswer: none({ itemsCut: 2, repliesCut: 1 }) });
    expect(noneEn).toContain('followup-replies-vy-none');
    expect(noneEn).toContain('followup-replies-vy-items-cut');
    expect(noneEn).toContain(`2 more action items beyond the first ${FOLLOWUP_REPLY_ITEMS_MAX} were not checked.`);
    expect(noneEn).toContain('followup-replies-vy-replies-cut');
    expect(noneEn).toContain('1 older reply was not read');
    const noneVi = panel(ONE_REPLY, 'vi', { ...status, vyAnswer: none({ itemsCut: 2, repliesCut: 3 }) });
    expect(noneVi).toContain('followup-replies-vy-none');
    expect(noneVi).toContain(`Còn 2 việc sau ${FOLLOWUP_REPLY_ITEMS_MAX} việc đầu chưa được đối chiếu.`);
    expect(noneVi).toContain('Còn 3 thư cũ hơn chưa được đọc');
    expect(noneVi).not.toMatch(/[–—]/);
    const nonePlain = panel(ONE_REPLY, 'en', { ...status, vyAnswer: none({}) });
    expect(nonePlain).toContain('followup-replies-vy-none');
    expect(nonePlain).not.toContain('followup-replies-vy-items-cut');
    expect(nonePlain).not.toContain('followup-replies-vy-replies-cut');
    // The list is built without reading the text of the replies; the note says what the button does instead of denying that any text is read.
    expect(enHtml).toContain('only the button below');
  });

  it('keeps vi and en i18n keys matched for followupReplies and commands.meetings.followup', () => {
    const enCatalog = catalog('en') as { meetings: { followupReplies: Record<string, unknown> }; commands: { meetings: { followup: Record<string, unknown> } } };
    const viCatalog = catalog('vi') as { meetings: { followupReplies: Record<string, unknown> }; commands: { meetings: { followup: Record<string, unknown> } } };
    const flat = (obj: Record<string, unknown>, prefix = ''): string[] =>
      Object.entries(obj).flatMap(([k, v]) => (typeof v === 'object' && v !== null ? flat(v as Record<string, unknown>, `${prefix}${k}.`) : [`${prefix}${k}`])).sort();
    expect(flat(viCatalog.meetings.followupReplies)).toEqual(flat(enCatalog.meetings.followupReplies));
    expect(flat(viCatalog.commands.meetings.followup)).toEqual(flat(enCatalog.commands.meetings.followup));
  });
});
