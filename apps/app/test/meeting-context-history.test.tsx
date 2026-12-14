// SPDX-License-Identifier: AGPL-3.0-only
// Continuity across earlier readable meetings linked to the same project, customer or deal (#8698):
// renders published decisions and still-open action items with live task status, hides private task status
// behind `taskHidden`, gives the recorder a carry-to-notes button, hides the card when empty, and filters
// entries by shared scope.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { MeetingContextHistory } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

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

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params,
    search,
    ...rest
  }: {
    children?: React.ReactNode;
    to?: string;
    params?: { slug?: string; id?: string };
    search?: Record<string, string | undefined>;
    [key: string]: unknown;
  }) => {
    const base = (to ?? '/o/$slug/meetings/$id').replace('$slug', params?.slug ?? 'org').replace('$id', params?.id ?? '');
    const qs = search ? new URLSearchParams(Object.entries(search).filter((e): e is [string, string] => typeof e[1] === 'string')).toString() : '';
    return (
      <a href={qs ? `${base}?${qs}` : base} {...rest}>
        {children}
      </a>
    );
  },
}));

const {
  MeetingContextHistory,
  activeContextScopes,
  filterContextHistoryMeetings,
  formatScopeChipLabel,
  scopeFilterKey,
  summarizeContextHistoryMeetings,
} = await import('../src/components/meeting-context-history.tsx');

const ME = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const LAN = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c';
const PROJECT_SCOPE = { kind: 'project' as const, targetId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a61', label: 'ERP Rollout' };
const PARTY_SCOPE = { kind: 'party' as const, targetId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a62', label: 'Acme Vietnam' };

const sampleHistory = (over: Partial<MeetingContextHistory> = {}): MeetingContextHistory => ({
  meetingId: 'm-now',
  scopes: [PROJECT_SCOPE, PARTY_SCOPE],
  meetings: [
    {
      meetingId: 'm-prev-1',
      title: 'Sprint 4 review',
      startedAt: '2026-11-12T02:00:00.000Z',
      matchedScopes: [PROJECT_SCOPE],
      decisions: ['Freeze invoice layout for pilot'],
      openItems: [
        {
          id: 'item-1',
          title: 'Send revised quote',
          who: 'Lan',
          whoUserId: LAN,
          assigneeSeat: null,
          when: 'Friday',
          whenDate: null,
          assigned: true,
          taskStatus: 'in_progress',
          due: '2026-12-01T00:00:00.000Z',
        },
        {
          id: 'item-2',
          title: 'Unassigned follow-up',
          who: '',
          whoUserId: null,
          assigneeSeat: null,
          when: '',
          whenDate: null,
          assigned: false,
          taskStatus: null,
          due: null,
        },
      ],
    },
    {
      meetingId: 'm-prev-2',
      title: 'Customer kickoff',
      startedAt: '2026-11-05T02:00:00.000Z',
      matchedScopes: [PARTY_SCOPE],
      decisions: ['Deliver onboarding checklist'],
      openItems: [],
    },
  ],
  hasMore: false,
  totalDecisions: 2,
  totalOpenItems: 2,
  ...over,
});

function render(data: MeetingContextHistory | undefined, opts: { isRecorder?: boolean } = {}) {
  client.current.clear();
  if (data) client.current.setQueryData(['meetings', 'series', 'contextHistory'], data);
  client.current.setQueryData(['org', 'get'], {
    role: 'member',
    members: [
      { userId: ME, email: 'me@example.com', displayName: 'Me', role: 'member' },
      { userId: LAN, email: 'lan@example.com', displayName: 'Chị Lan', role: 'member' },
    ],
  });
  client.current.setQueryData(['me', 'get'], { userId: ME });
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale="en" messages={catalog('en')}>
        <MeetingContextHistory slug="dos" meetingId="m-now" isRecorder={opts.isRecorder ?? false} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('meeting context history card (#8698)', () => {
  it('renders nothing when there are no earlier meetings or data has not loaded', () => {
    expect(render(undefined)).toBe('');
    expect(render(sampleHistory({ meetings: [], totalDecisions: 0, totalOpenItems: 0 }))).toBe('');
  });

  it('renders prior meeting links, published decisions, open items, status badges and scope filters', () => {
    const html = render(sampleHistory(), { isRecorder: false });
    expect(html).toContain('data-testid="meeting-context-history"');
    expect(html).toContain(en.meetings.contextHistory.title);
    expect(html).toContain('href="/o/dos/meetings?meetingsTab=decisions"');
    expect(html).toContain(en.meetings.contextHistory.decisionsRegisterLink);
    expect(html).toContain('2 earlier meetings, 2 decisions, 2 open items.');
    expect(html).toContain('href="/o/dos/meetings/m-prev-1"');
    expect(html).toContain('Sprint 4 review');
    expect(html).toContain('2026-11-12');
    expect(html).toContain('Freeze invoice layout for pilot');
    expect(html).toContain('Send revised quote');
    expect(html).toContain('Chị Lan');
    expect(html).toContain(en.meetings.series.status.in_progress);
    expect(html).toContain('Due 2026-12-01');
    expect(html).toContain(en.meetings.series.unassigned);
    expect(html).toContain('data-testid="context-history-filters"');
    expect(html).toContain('Project: ERP Rollout');
    expect(html).toContain('Customer: Acme Vietnam');
    expect(html).not.toContain(en.meetings.series.carry);
  });

  it('shows the carry-to-notes button only for the recorder', () => {
    const html = render(sampleHistory(), { isRecorder: true });
    expect(html.match(new RegExp(`>${en.meetings.series.carry}<`, 'g'))).toHaveLength(2);
  });

  it('shows taskHidden muted text and truncation notices when cut or more meetings exist', () => {
    const base = sampleHistory();
    const first = base.meetings[0]!;
    const html = render(
      sampleHistory({
        hasMore: true,
        meetings: [
          {
            ...first,
            decisionsCut: true,
            openItemsCut: true,
            openItems: [
              {
                id: 'item-hidden',
                title: 'Private project task',
                who: '',
                whoUserId: null,
                assigneeSeat: null,
                when: '',
                whenDate: null,
                assigned: true,
                taskStatus: null,
                due: null,
                taskHidden: true,
              },
            ],
          },
        ],
      }),
    );
    expect(html).toContain('data-testid="context-history-task-hidden"');
    expect(html).toContain('data-testid="context-history-decisions-cut"');
    expect(html).toContain('data-testid="context-history-open-items-cut"');
    expect(html).toContain('data-testid="context-history-more"');
    expect(html).not.toContain('data-testid="context-history-filters"');
  });

  it('filters meetings by selected scope, drops absent scopes, summarizes filtered counts and formats null scope labels cleanly', () => {
    const data = sampleHistory();
    const dealScope = { kind: 'deal' as const, targetId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a63', label: 'Annual Plan' };
    expect(activeContextScopes([...data.scopes, dealScope], data.meetings)).toEqual([PROJECT_SCOPE, PARTY_SCOPE]);
    expect(filterContextHistoryMeetings(data.meetings, null).map((m) => m.meetingId)).toEqual(['m-prev-1', 'm-prev-2']);
    const projectOnly = filterContextHistoryMeetings(data.meetings, scopeFilterKey(PROJECT_SCOPE));
    expect(projectOnly.map((m) => m.meetingId)).toEqual(['m-prev-1']);
    expect(summarizeContextHistoryMeetings(projectOnly)).toEqual({ meetings: 1, decisions: 1, openItems: 2 });
    const partyOnly = filterContextHistoryMeetings(data.meetings, scopeFilterKey(PARTY_SCOPE));
    expect(partyOnly.map((m) => m.meetingId)).toEqual(['m-prev-2']);
    expect(summarizeContextHistoryMeetings(partyOnly)).toEqual({ meetings: 1, decisions: 1, openItems: 0 });
    expect(formatScopeChipLabel({ kind: 'project', label: null }, 'Project')).toBe('Project');
    expect(formatScopeChipLabel({ kind: 'project', label: '   ' }, 'Project')).toBe('Project');
    expect(formatScopeChipLabel({ kind: 'project', label: 'ERP Rollout' }, 'Project')).toBe('Project: ERP Rollout');
  });
});
