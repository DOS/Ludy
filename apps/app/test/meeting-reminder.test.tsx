// SPDX-License-Identifier: AGPL-3.0-only
// "Soạn nhắc việc" (Meetings #6055), rendered on the server: it lists the overdue open items with a button each and nothing else (no draft until an item is picked, nothing sent), it appears only for
// a meeting linked to a customer with a Zalo direct thread, and its words, built by code from one item, hold the title and the due day only, in Vietnamese and English with the same keys.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildMeetingReminderDraft } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog, translatorFor } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const modules = vi.hoisted(() => ({ current: ['kernel', 'crm', 'social', 'meetings'] as string[], fail: false }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: String };
});
vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => {
    if (modules.fail) throw new Error('config not loaded');
    return { modules: modules.current };
  },
}));
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useParams: () => ({ slug: 'acme' }),
  useNavigate: () => () => Promise.resolve(),
}));

const { MeetingReminder } = await import('../src/components/meeting-reminder.tsx');

const thread = (id: string, provider = 'zalo_oa', kind = 'direct') => ({ id, kind, status: 'new', channel: { connectionId: 'cc1', provider, displayName: 'OA Cửa hàng' }, lastMessageAt: '2026-11-14T08:00:00.000Z' });
const OVERDUE = { meetingId: 'm1', items: [{ itemId: 'i1', title: 'Gửi báo giá đợt hai', dueOn: '2026-12-01' }, { itemId: 'i2', title: 'Chuyển khoản tiền cọc', dueOn: '2026-11-20' }] };

function render(over: unknown, threads: unknown[], locale: 'en' | 'vi' = 'en'): string {
  if (over !== undefined) client.current.setQueryData(['meetings', 'reminder', 'overdueItems'], over);
  client.current.setQueryData(['meetings', 'links', 'list'], [{ id: 'l1', meetingId: 'm1', kind: 'party', targetId: 'p1', label: 'Anh Nam', createdBy: 'u1', createdAt: '2026-11-11T08:00:00.000Z' }]);
  client.current.setQueryData(['crm', 'contacts', 'conversations'], threads);
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <MeetingReminder meetingId="m1" />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('MeetingReminder', () => {
  beforeEach(() => {
    client.current.clear();
    modules.current = ['kernel', 'crm', 'social', 'meetings'];
  });

  it('lists the overdue items with a button each and, until one is picked, no text, no thread choice and nothing to open', () => {
    const html = render(OVERDUE, [thread('t1')]);
    expect(html).toContain('data-testid="meeting-reminder"');
    expect(html.match(/data-testid="meeting-reminder-item"/g)).toHaveLength(2);
    expect(html.match(/data-testid="meeting-reminder-write"/g)).toHaveLength(2);
    expect(html).toContain('Gửi báo giá đợt hai');
    expect(html).toContain('01/12/2026');
    expect(html).toContain('20/11/2026');
    expect(html).toContain(en.meetings.reminder.write);
    // Each button names its item, so a screen reader can tell the rows apart.
    expect(html).toContain(`aria-label="${en.meetings.reminder.write}: Gửi báo giá đợt hai"`);
    expect(html).not.toContain('data-testid="meeting-reminder-draft"');
    expect(html).not.toContain('data-testid="meeting-reminder-open"');
  });

  it('shows nothing without an overdue item, without a Zalo direct thread, without the CRM, Hộp thư or Meetings app, or when the read was refused (a viewer)', () => {
    expect(render({ meetingId: 'm1', items: [] }, [thread('t1')])).toBe('');
    expect(render(OVERDUE, [thread('t1', 'facebook_page')])).toBe('');
    expect(render(OVERDUE, [thread('t1', 'zalo_oa', 'comment_thread')])).toBe('');
    expect(render(OVERDUE, [])).toBe('');
    modules.current = ['kernel', 'meetings'];
    expect(render(OVERDUE, [thread('t1')])).toBe('');
    modules.current = ['kernel', 'crm', 'social', 'meetings'];
    client.current.clear();
    // The read was refused or has not answered: no data, no panel.
    expect(render(undefined, [thread('t1')])).toBe('');
  });

  it('draws nothing, and does not throw, when the apps of the org are not known (a results screen rendered without the config)', () => {
    modules.fail = true;
    try {
      expect(render(OVERDUE, [thread('t1')])).toBe('');
    } finally {
      modules.fail = false;
    }
  });

  it('is written in Vietnamese and English with the same keys', () => {
    const html = render(OVERDUE, [thread('t1')], 'vi');
    expect(html).toContain(viMessages.meetings.reminder.title);
    expect(Object.keys(viMessages.meetings.reminder).sort()).toEqual(Object.keys(en.meetings.reminder).sort());
    expect(Object.keys(viMessages.commands.meetings.reminder).sort()).toEqual(Object.keys(en.commands.meetings.reminder).sort());
  });
});

describe('the reminder text in the two languages', () => {
  type Say = (key: string, values?: Record<string, string | number>) => string;
  for (const locale of ['vi', 'en'] as const) {
    it(`holds the item's title and due day and the fixed words only, clean, in ${locale}`, () => {
      const say = translatorFor(locale) as unknown as Say;
      const draft = buildMeetingReminderDraft({
        title: 'Gửi báo giá đợt hai',
        dueOn: '2026-12-01',
        labels: { greeting: say('meetings.reminder.greeting'), line: (title, date) => say('meetings.reminder.line', { title, date }), closing: say('meetings.reminder.closing') },
      });
      expect(draft.ok).toBe(true);
      expect(draft.fits).toBe(true);
      expect(draft.text).toContain('"Gửi báo giá đợt hai"');
      expect(draft.text).toContain('01/12/2026');
      expect(draft.text).not.toContain('{');
      for (const dash of [String.fromCharCode(0x2014), String.fromCharCode(0x2013)]) expect(draft.text.includes(dash)).toBe(false);
      expect(draft.text).not.toMatch(/\b(Vy|Ly|Dy|Uy)\b/u);
    });
  }
});
