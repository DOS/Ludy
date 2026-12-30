// SPDX-License-Identifier: AGPL-3.0-only
// A task made from an email (#13952): who does it and by when reach the server, and it works with the Projects app off.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { zMailCrossAppCreateTaskInput, type MailThreadLinkView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'acme',
}));

vi.mock('../src/lib/root-assignee.ts', () => ({ useRootAssigneeLabel: () => 'Chủ công ty' }));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, params }: { children?: ReactNode; to: string; params: Record<string, string> }) =>
    createElement('a', { href: to.replace('$slug', params.slug ?? '').replace('$id', params.id ?? '') }, children),
}));

const { MailTaskAssigneeDueFields, MailThreadLinksStrip, buildMailTaskInput } = await import(
  '../src/components/mail/mail-cross-app-dialogs.tsx'
);

const THREAD_ID = '11111111-1111-4111-8111-111111111111';
const POSITION_ID = '22222222-2222-4222-8222-222222222222';
const PROJECT_ID = '33333333-3333-4333-8333-333333333333';
const TASK_ID = '44444444-4444-4444-8444-444444444444';
const FORM = {
  title: ' Gọi lại khách ',
  description: '',
  assigneePositionId: '',
  dueOn: '',
  projectId: '',
  priority: 'medium' as const,
};

function render(node: ReactNode): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="vi" messages={catalog('vi')}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('a task made from an email (#13952)', () => {
  it('sends the assignee and the end of the due day in the time zone of the person', () => {
    const input = buildMailTaskInput(
      THREAD_ID,
      { ...FORM, assigneePositionId: POSITION_ID, dueOn: '2027-01-15' },
      'Asia/Ho_Chi_Minh',
    );
    expect(input).toEqual({
      threadId: THREAD_ID,
      title: 'Gọi lại khách',
      assigneePositionId: POSITION_ID,
      due: '2027-01-15T16:59:00.000Z',
    });
    expect(zMailCrossAppCreateTaskInput.parse(input)).toEqual(input);
  });

  it('leaves out what was not chosen, and sends a priority only with a project', () => {
    expect(buildMailTaskInput(THREAD_ID, FORM, 'Asia/Ho_Chi_Minh')).toEqual({ threadId: THREAD_ID, title: 'Gọi lại khách' });
    expect(buildMailTaskInput(THREAD_ID, { ...FORM, projectId: PROJECT_ID }, 'Asia/Ho_Chi_Minh')).toMatchObject({
      projectId: PROJECT_ID,
      priority: 'medium',
    });
  });

  it('offers the owner first, then the positions still in use, and an optional due date', () => {
    const html = render(
      <MailTaskAssigneeDueFields
        positions={[
          { id: POSITION_ID, title: 'Kinh doanh', status: 'active' },
          { id: PROJECT_ID, title: 'Vị trí cũ', status: 'archived' },
        ]}
        assigneePositionId=""
        dueOn=""
        onAssigneeChange={() => undefined}
        onDueChange={() => undefined}
      />,
    );
    expect(html.indexOf('Chủ công ty')).toBeGreaterThan(-1);
    expect(html.indexOf('Chủ công ty')).toBeLessThan(html.indexOf('Kinh doanh'));
    expect(html).not.toContain('Vị trí cũ');
    expect(html).toContain('data-testid="mail-create-task-due-input"');
    expect(html).toContain('Hạn hoàn thành (không bắt buộc)');
  });

  it('opens the task from its chip without asking for the Projects app', () => {
    const link: MailThreadLinkView = {
      id: '55555555-5555-4555-8555-555555555555',
      mailboxId: '66666666-6666-4666-8666-666666666666',
      threadId: THREAD_ID,
      targetKind: 'task',
      targetId: TASK_ID,
      createdBy: '77777777-7777-4777-8777-777777777777',
      createdAt: '2026-12-30T00:00:00.000Z',
    };
    const html = render(
      <MailThreadLinksStrip slug="acme" links={[link]} messengerEnabled={false} crmEnabled={false} financeEnabled={false} />,
    );
    expect(html).toContain(`href="/acme/tasks/${TASK_ID}"`);
  });
});
