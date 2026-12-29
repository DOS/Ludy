// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for persisted channelId on saved Mail-to-Chat link chips (#13648):
// - Reloaded Mail threads render Chat link chips with ?channel=<id>&message=<id> (and &thread=<parentId> for replies)
//   directly from MailThreadLinkView.channelId without ephemeral client state.
// - Inaccessible private/DM Chat links (channelId: null) fail closed as non-clickable badges instead of
//   emitting broken ?message=<id> links without a channel, even if stale chatChannelByMessageId entries exist.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { MailThreadLinkView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'acme',
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params,
    search,
    ...rest
  }: {
    children?: ReactNode;
    to?: string;
    params?: Record<string, string>;
    search?: Record<string, string | undefined>;
  } & Record<string, unknown>) => {
    const basePath = (typeof to === 'string' ? to : '#')
      .replace('$slug', params?.slug ?? '')
      .replace('$id', params?.id ?? '')
      .replace('$contactId', params?.contactId ?? '')
      .replace('$dealId', params?.dealId ?? '');
    const entries = Object.entries(search ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
    const qs = entries.length > 0 ? `?${new URLSearchParams(entries).toString()}` : '';
    return createElement('a', { href: `${basePath}${qs}`, ...rest }, children);
  },
}));

const { MailThreadLinksStrip } = await import('../src/components/mail/mail-cross-app-dialogs.tsx');

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const MAILBOX_ID = '01950000-0000-7000-8000-000000000001';
const THREAD_ID = '01950000-0000-7000-8000-000000000002';
const USER_ID = '01950000-0000-7000-8000-000000000003';
const CHANNEL_PUBLIC_ID = '01950000-0000-7000-8000-000000000010';
const CHANNEL_STALE_PRIVATE_ID = '01950000-0000-7000-8000-000000000099';
const MSG_PUBLIC_ID = '01950000-0000-7000-8000-000000000020';
const MSG_REPLY_ID = '01950000-0000-7000-8000-000000000021';
const PARENT_MSG_ID = '01950000-0000-7000-8000-000000000022';
const MSG_PRIVATE_ID = '01950000-0000-7000-8000-000000000023';

const BASE_LINK = {
  mailboxId: MAILBOX_ID,
  threadId: THREAD_ID,
  createdBy: USER_ID,
  createdAt: '2026-12-29T08:00:00.000Z',
} as const;

describe('MailThreadLinksStrip persisted Chat channelId (#13648)', () => {
  it('links directly to channel and message (plus thread for replies) after reload without ephemeral client state', () => {
    const links: MailThreadLinkView[] = [
      {
        ...BASE_LINK,
        id: '01950000-0000-7000-8000-000000000101',
        targetKind: 'messenger_message',
        targetId: MSG_PUBLIC_ID,
        channelId: CHANNEL_PUBLIC_ID,
        parentMessageId: null,
      },
      {
        ...BASE_LINK,
        id: '01950000-0000-7000-8000-000000000102',
        targetKind: 'messenger_message',
        targetId: MSG_REPLY_ID,
        channelId: CHANNEL_PUBLIC_ID,
        parentMessageId: PARENT_MSG_ID,
      },
    ];

    const html = renderWithIntl(
      <MailThreadLinksStrip
        slug="acme"
        links={links}
        messengerEnabled
        projectsEnabled
        crmEnabled
        financeEnabled
      />,
    );

    expect(html).toContain(
      `href="/acme/messenger?channel=${CHANNEL_PUBLIC_ID}&amp;message=${MSG_PUBLIC_ID}"`,
    );
    expect(html).toContain(
      `href="/acme/messenger?channel=${CHANNEL_PUBLIC_ID}&amp;thread=${PARENT_MSG_ID}&amp;message=${MSG_REPLY_ID}"`,
    );
    expect(html).toContain('max-md:min-h-11');
  });

  it('fails closed to a non-clickable badge when channelId is null (non-member private channel) even with stale fallback state', () => {
    const links: MailThreadLinkView[] = [
      {
        ...BASE_LINK,
        id: '01950000-0000-7000-8000-000000000103',
        targetKind: 'messenger_message',
        targetId: MSG_PRIVATE_ID,
        channelId: null,
        parentMessageId: null,
      },
    ];

    const html = renderWithIntl(
      <MailThreadLinksStrip
        slug="acme"
        links={links}
        messengerEnabled
        projectsEnabled
        crmEnabled
        financeEnabled
        chatChannelByMessageId={{ [MSG_PRIVATE_ID]: CHANNEL_STALE_PRIVATE_ID }}
      />,
    );

    expect(html).toContain(`data-testid="mail-thread-link-messenger_message-${MSG_PRIVATE_ID}"`);
    expect(html).not.toContain('<a ');
    expect(html).not.toContain(CHANNEL_STALE_PRIVATE_ID);
    expect(html).not.toContain(`message=${MSG_PRIVATE_ID}`);
  });

  it('renders a non-clickable badge when Messenger app is disabled even if channelId is present', () => {
    const links: MailThreadLinkView[] = [
      {
        ...BASE_LINK,
        id: '01950000-0000-7000-8000-000000000104',
        targetKind: 'messenger_message',
        targetId: MSG_PUBLIC_ID,
        channelId: CHANNEL_PUBLIC_ID,
        parentMessageId: null,
      },
    ];

    const html = renderWithIntl(
      <MailThreadLinksStrip
        slug="acme"
        links={links}
        messengerEnabled={false}
        projectsEnabled
        crmEnabled
        financeEnabled
      />,
    );

    expect(html).toContain(`data-testid="mail-thread-link-messenger_message-${MSG_PUBLIC_ID}"`);
    expect(html).not.toContain('<a ');
  });

  it('removes ephemeral chatChannelByMessageId state from routes/mail.tsx', () => {
    const routeSource = readFileSync(fileURLToPath(new URL('../src/routes/mail.tsx', import.meta.url)), 'utf8');
    expect(routeSource).not.toContain('chatChannelByMessageId');
  });
});
