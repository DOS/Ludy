// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for Wave 14A Slice 4 (#6753): per-connection opt-in toggles for pushing personal to-do timeblocks to
// Google Calendar, Microsoft 365, and CalDAV, title visibility opt-in + privacy disclosure, mobile tap targets, and
// AI-off independence.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CalendarConnectionView } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const apiState = vi.hoisted(() => ({ qc: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  apiState.qc = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    client: node([]),
    orpc: node([]),
    queryClient: apiState.qc,
    getCurrentOrg: () => 'demo-org',
    errorMessage: (e: unknown) => String(e),
  };
});

vi.mock('../src/components/linked-meetings.tsx', () => ({
  meetingsInstalled: () => false,
}));

const { ExternalCalendars } = await import('../src/routes/calendar-connections.tsx');

function conn(over: Partial<CalendarConnectionView> = {}): CalendarConnectionView {
  return {
    id: '01900000-0000-7000-8000-000000000001',
    provider: 'google',
    displayName: 'lan@example.com',
    status: 'active',
    statusReason: null,
    lastSyncedAt: null,
    writeBack: false,
    canWriteBack: true,
    writeBackTodos: false,
    todoWriteBackTitles: false,
    readEvents: false,
    canReadEvents: false,
    connectedAt: '2026-12-06T00:00:00.000Z',
    ...over,
  };
}

function render(rows: CalendarConnectionView[], canEdit = true, locale: 'vi' | 'en' = 'vi'): string {
  apiState.qc.setQueryData(['calendar', 'providers'], ['google_calendar', 'microsoft_calendar']);
  apiState.qc.setQueryData(['calendar', 'caldavAvailable'], true);
  apiState.qc.setQueryData(['calendar', 'connections'], rows);
  return renderToStaticMarkup(
    <QueryClientProvider client={apiState.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <ExternalCalendars canEdit={canEdit} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('ExternalCalendars todo write-back toggles (#6753)', () => {
  beforeEach(() => apiState.qc.clear());

  it('renders both todo write-back toggles off by default with disabled title checkbox, privacy disclosure, and 44px mobile tap targets', () => {
    for (const locale of ['vi', 'en'] as const) {
      const messages = locale === 'vi' ? viMessages : en;
      const html = render([conn()], true, locale);
      expect(html).toContain('data-testid="calendar-write-back-todos"');
      expect(html).toContain('data-testid="calendar-todo-write-back-titles"');
      expect(html).toContain('data-testid="calendar-todo-write-back-disclosure"');
      expect(html).toContain(messages.workingHours.externalWriteBackTodos);
      expect(html).toContain(messages.workingHours.externalTodoWriteBackTitles);
      expect(html).toContain(messages.workingHours.externalTodoWriteBackTitlesDisclosure);
      expect(html).toContain('max-md:min-h-11');
      // Title visibility checkbox is disabled while writeBackTodos is false.
      const titleIdx = html.indexOf('data-testid="calendar-todo-write-back-titles"');
      const titleTag = html.slice(Math.max(0, html.lastIndexOf('<', titleIdx)), html.indexOf('>', titleIdx) + 1);
      expect(titleTag).toMatch(/aria-disabled="true"|data-disabled/);
    }
  });

  it('enables the real-title toggle across Google, Microsoft, and CalDAV when writeBackTodos is active', () => {
    for (const provider of ['google', 'microsoft', 'caldav'] as const) {
      const html = render([conn({ provider, writeBackTodos: true, todoWriteBackTitles: false })], true, 'vi');
      const writeBackIdx = html.indexOf('data-testid="calendar-write-back-todos"');
      const writeBackTag = html.slice(Math.max(0, html.lastIndexOf('<', writeBackIdx)), html.indexOf('>', writeBackIdx) + 1);
      expect(writeBackTag).toMatch(/aria-checked="true"|data-checked/);

      const titleIdx = html.indexOf('data-testid="calendar-todo-write-back-titles"');
      const titleTag = html.slice(Math.max(0, html.lastIndexOf('<', titleIdx)), html.indexOf('>', titleIdx) + 1);
      expect(titleTag).not.toMatch(/aria-disabled="true"|data-disabled/);
    }
  });

  it('hides write-back toggles for viewers and shows reconnect CTA when write scope is missing on OAuth connections', () => {
    expect(render([conn()], false, 'vi')).not.toContain('data-testid="calendar-write-back-todos"');
    const missingScope = render([conn({ provider: 'google', canWriteBack: false })], true, 'vi');
    expect(missingScope).not.toContain('data-testid="calendar-write-back-todos"');
    expect(missingScope).toContain(viMessages.workingHours.externalWriteBackTodos);
    expect(missingScope).toContain(viMessages.workingHours.externalAllowWriteBack);
  });
});
