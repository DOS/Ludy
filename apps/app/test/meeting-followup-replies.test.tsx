// SPDX-License-Identifier: AGPL-3.0-only
// "Khách đã trả lời thư theo dõi" (Meetings #6102): the recorder's panel under the follow-up button, rendered on the server with an answer given. It says how many recipients answered, lists each
// with the day and a link to the thread in Hộp thư (only when the Inbox app is installed), counts replies whose sender was not verified in one line, says the rule in one line when nobody has
// answered, never shows a reply text, and shows nothing before the answer is there or when no follow-up mail has gone out.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FollowupReplies, FollowupReplyCheckAnswer, FollowupReplyStatus } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';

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

  // #7509: the check reads the newest replies and the first 20 items; when the caps left some out the panel says so, and says nothing when they did not.
  it('says how many action items and replies the caps left out, and nothing when none was left out (#7509)', () => {
    const checked = (extra: Partial<FollowupReplyCheckAnswer>): FollowupReplyCheckAnswer => ({
      state: 'checked',
      errorCode: null,
      dropped: 0,
      items: [{ itemId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a03', title: 'Confirm price appendix', status: 'no_word', quote: null, address: null, conversationId: null, repliedAt: null }],
      ...extra,
    });
    const status = { replyStatus: { meetingId: MEETING, enabled: true, reason: null } } as const;
    const enHtml = panel(ONE_REPLY, 'en', { ...status, vyAnswer: checked({ itemsCut: 3, repliesCut: 2, mailsCut: 5 }) });
    expect(enHtml).toContain('followup-replies-vy-items-cut');
    expect(enHtml).toContain('3 more action items beyond the first 20 were not checked.');
    expect(enHtml).toContain('followup-replies-vy-replies-cut');
    expect(enHtml).toContain('2 older replies were not read');
    expect(enHtml).toContain('followup-replies-vy-mails-cut');
    expect(enHtml).toContain('5 older sent mails were not looked at');
    const viHtml = panel(ONE_REPLY, 'vi', { ...status, vyAnswer: checked({ itemsCut: 1, repliesCut: 4, mailsCut: 1 }) });
    expect(viHtml).toContain('Còn 1 việc sau 20 việc đầu chưa được đối chiếu.');
    expect(viHtml).toContain('Còn 4 thư cũ hơn chưa được đọc');
    expect(viHtml).toContain('Còn 1 thư đã gửi cũ hơn chưa được xem');
    expect(viHtml).not.toMatch(/[–—]/);
    const plain = panel(ONE_REPLY, 'en', { ...status, vyAnswer: checked({}) });
    expect(plain).toContain('followup-replies-vy-results');
    expect(plain).not.toContain('followup-replies-vy-items-cut');
    expect(plain).not.toContain('followup-replies-vy-replies-cut');
    expect(plain).not.toContain('followup-replies-vy-mails-cut');
    // The list is built without reading the text of the replies; the note says what the button does instead of denying that any text is read.
    expect(enHtml).toContain('only the button below');
    // The blind spots of the judging are said on the panel (#7597): the 1,500 characters read of a reply and a retraction that is not a reply to our mail.
    expect(enHtml).toContain('first 1,500 characters');
  });

  // #7634: a reply read only to its first 1,500 characters is said on the panel, with the results and with "nothing to check".
  it('says how many replies were read only in part, and nothing when none was', () => {
    const status = { replyStatus: { meetingId: MEETING, enabled: true, reason: null } } as const;
    const answer = (extra: Partial<FollowupReplyCheckAnswer>): FollowupReplyCheckAnswer => ({
      state: 'checked',
      errorCode: null,
      dropped: 0,
      items: [{ itemId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a03', title: 'Confirm price appendix', status: 'no_word', quote: null, address: null, conversationId: null, repliedAt: null }],
      ...extra,
    });
    // Under the real provider, so the number is formatted for the locale ("1,500" in English, "1.500" in Vietnamese).
    const panelIn = (locale: 'en' | 'vi', extra: { replyStatus: FollowupReplyStatus; vyAnswer: FollowupReplyCheckAnswer }) => {
      setActiveLocale(locale);
      return renderToStaticMarkup(
        <QueryClientProvider client={client.current}>
          <I18nProvider>
            <FollowupRepliesPanel replies={ONE_REPLY} initialReplyStatus={extra.replyStatus} initialVyAnswer={extra.vyAnswer} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    };
    const one = panelIn('en', { ...status, vyAnswer: answer({ repliesClipped: 1 }) });
    expect(one).toContain('followup-replies-vy-replies-clipped');
    expect(one).toContain('1 reply was read only to its first 1,500 characters');
    const many = panelIn('en', { ...status, vyAnswer: answer({ repliesClipped: 3 }) });
    expect(many).toContain('3 replies were read only to their first 1,500 characters');
    const vi = panelIn('vi', { ...status, vyAnswer: answer({ repliesClipped: 2 }) });
    expect(vi).toContain('2 thư chỉ được đọc 1.500 ký tự đầu');
    expect(vi).not.toMatch(/[–—]/);
    const none = panelIn('en', { ...status, vyAnswer: { state: 'none', errorCode: null, items: [], dropped: 0, repliesClipped: 1 } });
    expect(none).toContain('followup-replies-vy-replies-clipped');
    expect(panelIn('en', { ...status, vyAnswer: answer({}) })).not.toContain('followup-replies-vy-replies-clipped');
  });

  // #7511: "nothing to check" must not hide that the caps left something out.
  it('says what the caps left out also when there is nothing to check (#7511)', () => {
    const none: FollowupReplyCheckAnswer = { state: 'none', errorCode: null, items: [], dropped: 0, itemsCut: 2, repliesCut: 1, mailsCut: 3 };
    const status = { replyStatus: { meetingId: MEETING, enabled: true, reason: null } } as const;
    const html = panel(ONE_REPLY, 'en', { ...status, vyAnswer: none });
    expect(html).toContain('followup-replies-vy-none');
    expect(html).toContain('2 more action items beyond the first 20 were not checked.');
    expect(html).toContain('1 older reply was not read');
    expect(html).toContain('3 older sent mails were not looked at');
    const plain = panel(ONE_REPLY, 'en', { ...status, vyAnswer: { state: 'none', errorCode: null, items: [], dropped: 0 } });
    expect(plain).toContain('followup-replies-vy-none');
    expect(plain).not.toContain('followup-replies-vy-items-cut');
    expect(plain).not.toContain('followup-replies-vy-replies-cut');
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
