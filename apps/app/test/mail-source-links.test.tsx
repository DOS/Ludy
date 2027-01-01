// SPDX-License-Identifier: AGPL-3.0-only
// The email address Mail writes into chat, tasks and CRM notes opens the email (#14028).
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MailSourceLinks } from '../src/components/mail-source-links.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import { findMailSourceRefs } from '../src/lib/mail-source-links.ts';

const moduleState = vi.hoisted(() => ({
  enabled: true,
}));

const useCrossAppModuleEnabledMock = vi.hoisted(() =>
  vi.fn((app: string, active = true) => active && app === 'mail' && moduleState.enabled),
);

vi.mock('../src/lib/cross-app-modules.ts', () => ({
  useCrossAppModuleEnabled: useCrossAppModuleEnabledMock,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params,
    search,
    className,
  }: {
    children?: ReactNode;
    to: string;
    params: { slug: string };
    search: Record<string, string>;
    className?: string;
  }) => createElement('a', { href: `${to.replace('$slug', params.slug)}?${new URLSearchParams(search)}`, className }, children),
}));

const MAILBOX = '01900000-0000-7000-8000-000000000001';
const THREAD = '01900000-0000-7000-8000-000000000002';
const OTHER = '01900000-0000-7000-8000-000000000003';
const path = (slug: string, thread = THREAD) => `/${slug}/mail?mailbox=${MAILBOX}&thread=${thread}`;
const sluglessPath = (thread = THREAD) => `/mail?mailbox=${MAILBOX}&thread=${thread}`;

const render = (text: string, slug = 'acme') =>
  renderToStaticMarkup(
    <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
      <MailSourceLinks text={text} slug={slug} />
    </IntlProvider>,
  );

describe('findMailSourceRefs', () => {
  it('reads the lines Mail writes into a chat card, a task and a CRM note', () => {
    for (const label of ['Mở chuỗi email', 'Nguồn email', 'Liên kết từ Ludy Mail']) {
      expect(findMailSourceRefs(`Báo giá\n${label}: ${path('acme')}`, 'acme')).toEqual([{ mailbox: MAILBOX, thread: THREAD }]);
      expect(findMailSourceRefs(`Báo giá\n${label}: ${sluglessPath()}`, 'acme')).toEqual([{ mailbox: MAILBOX, thread: THREAD }]);
    }
  });

  it('keeps working with org-independent paths after the organisation is renamed', () => {
    expect(findMailSourceRefs(`Nguồn email: ${sluglessPath()}`, 'acme-renamed')).toEqual([
      { mailbox: MAILBOX, thread: THREAD },
    ]);
  });

  it('lists each email once and keeps the last three, where Mail writes its own', () => {
    const threads = [1, 2, 3, 4].map((n) => `01900000-0000-7000-8000-00000000001${n}`);
    const text = [threads[0], ...threads].map((thread) => path('acme', thread)).join(' ');
    expect(findMailSourceRefs(text, 'acme').map((ref) => ref.thread)).toEqual(threads.slice(-3));
    const mixed = [sluglessPath(threads[0]), path('acme', threads[1]), sluglessPath(threads[2]), path('acme', threads[3])].join(' ');
    expect(findMailSourceRefs(mixed, 'acme').map((ref) => ref.thread)).toEqual(threads.slice(-3));
  });

  it('ignores another organisation, another host and other paths', () => {
    for (const text of [
      path('other'),
      `https://evil.example${path('acme')}`,
      `https://evil.example${sluglessPath()}`,
      `//evil.example${path('acme')}`,
      `//evil.example${sluglessPath()}`,
      `/${sluglessPath()}`,
      `foo${sluglessPath()}`,
      `/acme/mail?mailbox=${MAILBOX}`,
      `/mail?mailbox=${MAILBOX}`,
      `/mail?mailbox=not-a-uuid&thread=${THREAD}`,
      `/acme/tasks?mailbox=${MAILBOX}&thread=${THREAD}`,
      `${path('acme')}&view=x`,
      `${sluglessPath()}&view=x`,
      `${path('acme')}abc`,
      `${sluglessPath()}abc`,
      `${path('acme')}/evil`,
      `${sluglessPath()}/evil`,
    ]) {
      expect(findMailSourceRefs(text, 'acme'), text).toEqual([]);
    }
  });

  it('normalizes mixed-case org slugs and UUIDs when matching and deduplicating', () => {
    const upperMailbox = '01900000-0000-7000-8000-0000000000AB';
    const lowerMailbox = upperMailbox.toLowerCase();
    const upperThread = '01900000-0000-7000-8000-0000000000CD';
    const lowerThread = upperThread.toLowerCase();
    const text = `/Acme/mail?mailbox=${upperMailbox}&thread=${upperThread} /mail?mailbox=${upperMailbox}&thread=${upperThread} /acme/mail?mailbox=${lowerMailbox}&thread=${lowerThread}`;
    expect(findMailSourceRefs(text, 'acme')).toEqual([{ mailbox: lowerMailbox, thread: lowerThread }]);
  });
});

describe('MailSourceLinks', () => {
  beforeEach(() => {
    moduleState.enabled = true;
    useCrossAppModuleEnabledMock.mockClear();
  });

  it('links to the email inside the app with a phone sized target', () => {
    const html = render(`Nguồn email: ${path('acme')}`);
    expect(html).toContain(`href="/acme/mail?mailbox=${MAILBOX}&amp;thread=${THREAD}"`);
    expect(html).toContain('Mở email');
    expect(html).toContain('max-md:min-h-11');
  });

  it('links an org-independent email path under the current renamed slug', () => {
    const html = render(`Nguồn email: ${sluglessPath()}`, 'acme-renamed');
    expect(html).toContain(`href="/acme-renamed/mail?mailbox=${MAILBOX}&amp;thread=${THREAD}"`);
    expect(html).toContain('Mở email');
  });

  it('numbers the links when a text names more than one email', () => {
    const html = render(`${path('acme')}\n${path('acme', OTHER)}`);
    expect(html).toContain('Mở email 1');
    expect(html).toContain('Mở email 2');
  });

  it('renders nothing when Mail is disabled', () => {
    moduleState.enabled = false;
    expect(render(`Nguồn email: ${path('acme')}`)).toBe('');
    expect(render(`Nguồn email: ${sluglessPath()}`)).toBe('');
    expect(useCrossAppModuleEnabledMock).toHaveBeenCalledWith('mail', true);
  });

  it('renders nothing for ordinary text without querying module enablement', () => {
    expect(render('Gọi lại khách lúc 3 giờ')).toBe('');
    expect(useCrossAppModuleEnabledMock).not.toHaveBeenCalled();
  });
});
