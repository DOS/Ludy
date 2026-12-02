// SPDX-License-Identifier: AGPL-3.0-only
// "Khách đã trả lời thư theo dõi" (Meetings #6102): the recorder's panel under the follow-up button, rendered on the server with an answer given. It says how many recipients answered, lists each
// with the day and a link to the thread in Hộp thư (only when the Inbox app is installed), counts replies whose sender was not verified in one line, says the rule in one line when nobody has
// answered, never shows a reply text, and shows nothing before the answer is there or when no follow-up mail has gone out.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FollowupReplies } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const modules = vi.hoisted(() => ({ installed: ['kernel', 'social'] as string[] }));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
    Link: ({ children, to, params, search }: { children?: ReactNode; to: string; params?: Record<string, string>; search?: Record<string, string> }) =>
      createElement('a', { href: `${to.replace(/\$(\w+)/g, (_match, name: string) => params?.[name] ?? '')}${search ? `?c=${search.c}` : ''}` }, children),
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

function panel(replies: FollowupReplies, locale: 'en' | 'vi' = 'en') {
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <FollowupRepliesPanel replies={replies} />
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
});
