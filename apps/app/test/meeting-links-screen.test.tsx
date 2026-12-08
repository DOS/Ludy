// SPDX-License-Identifier: AGPL-3.0-only
// The links of a meeting and the meetings on a contact's or deal's page (L1, #2587). The recorder sees the links with a remove button and the add controls; a reader sees
// the links only; a contact or deal page lists exactly the rows the server returned (the server leaves out the meetings its viewer may not read, so nothing else is drawn).
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { MeetingLink, MeetingOfTarget, ProjectMeeting } from '@ludy/kernel-contract';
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
vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: ['kernel', 'crm', 'meetings', 'projects'] }) }));
vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => createElement('a', { href: to }, children),
  };
});

const { MeetingLinks } = await import('../src/components/meeting-links.tsx');
const { LinkedMeetings } = await import('../src/components/linked-meetings.tsx');
const { ProjectMeetingsCard } = await import('../src/components/project-meetings-card.tsx');
const { MeetingAskThread } = await import('../src/components/meeting-ask-customer.tsx');

const link = (over: Partial<MeetingLink>): MeetingLink => ({ id: 'l1', meetingId: 'm1', kind: 'party', targetId: 'p1', label: 'Công ty Acme', createdBy: 'u1', createdAt: '2026-11-11T08:00:00.000Z', ...over });
const wrap = (node: ReactNode) => (
  <QueryClientProvider client={client.current}>
    <IntlProvider locale="en" messages={catalog('en')}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

describe('MeetingLinks', () => {
  it('names each link and gives the recorder a remove button and the contact search', () => {
    client.current.setQueryData(['meetings', 'links', 'list'], [link({}), link({ id: 'l2', kind: 'calendar_event', targetId: 'e1', label: 'Tư vấn' })]);
    const html = renderToStaticMarkup(wrap(<MeetingLinks meetingId="m1" isRecorder />));
    expect(html).toContain('Công ty Acme');
    expect(html).toContain('Tư vấn');
    expect(html).toContain(en.meetings.links.kindParty);
    expect(html).toContain(en.meetings.links.kindCalendar_event);
    expect(html.match(/data-testid="meeting-link"/g)).toHaveLength(2);
    expect(html.match(new RegExp(`>${en.meetings.links.remove}<`, 'g'))).toHaveLength(2);
    expect(html).toContain(en.meetings.links.searchLabel);
  });

  it("shows the recorder Vy's suggestion as a suggestion to click (never linked by itself), and a reader none", () => {
    client.current.setQueryData(['meetings', 'links', 'list'], []);
    client.current.setQueryData(['meetings', 'links', 'suggest'], { tainted: true, ai: 'off', parties: [{ partyId: 'p9', name: 'Công ty Á Châu', mentions: 2, invited: false }], deals: [{ dealId: 'd9', title: 'Gói kế toán', partyId: 'p9', partyName: 'Công ty Á Châu', invited: false }] });
    const html = renderToStaticMarkup(wrap(<MeetingLinks meetingId="m1" isRecorder />));
    expect(html).toContain(en.meetings.links.suggestTitle);
    expect(html).toContain(en.meetings.links.suggestNote);
    expect(html.match(/data-testid="suggested-party"/g)).toHaveLength(1);
    expect(html.match(/data-testid="suggested-deal"/g)).toHaveLength(1);
    // Suggestions are not links: the linked list stays empty until a click.
    expect(html).not.toContain('data-testid="meeting-link"');
    expect(html).toContain(en.meetings.links.none);
    expect(renderToStaticMarkup(wrap(<MeetingLinks meetingId="m1" isRecorder={false} />))).not.toContain('suggested-links');
  });

  it('says a suggested contact comes from the calendar invitation, with the mention count only when the transcript names it too (#6057)', () => {
    client.current.setQueryData(['meetings', 'links', 'list'], []);
    client.current.setQueryData(['meetings', 'links', 'suggest'], {
      tainted: true,
      ai: 'off',
      parties: [
        { partyId: 'p1', name: 'Công ty Mới', mentions: 0, invited: true },
        { partyId: 'p2', name: 'Công ty Cũ', mentions: 3, invited: true },
      ],
      deals: [{ dealId: 'd1', title: 'Gói in ấn', partyId: 'p1', partyName: 'Công ty Mới', invited: true }],
    });
    const html = renderToStaticMarkup(wrap(<MeetingLinks meetingId="m1" isRecorder />));
    const text = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
    expect(html.match(/data-testid="suggested-party"/g)).toHaveLength(2);
    expect(text).toContain(`Công ty Mới (${en.meetings.links.suggestInvited})`);
    expect(text).toContain(`Công ty Cũ (${en.meetings.links.suggestInvited}, mentioned: 3)`);
    expect(text).toContain(`Gói in ấn (Công ty Mới, ${en.meetings.links.suggestInvited})`);
  });

  it('shows a reader the links with no remove button and no add controls', () => {
    client.current.setQueryData(['meetings', 'links', 'list'], [link({})]);
    const html = renderToStaticMarkup(wrap(<MeetingLinks meetingId="m1" isRecorder={false} />));
    expect(html).toContain('Công ty Acme');
    expect(html).not.toContain(`>${en.meetings.links.remove}<`);
    expect(html).not.toContain(en.meetings.links.searchLabel);
  });

  it('shows a link to a project with its kind and a remove button for the recorder, and no add-project control while the meeting has one (#5887)', () => {
    client.current.setQueryData(['meetings', 'links', 'list'], [link({ id: 'l3', kind: 'project', targetId: '0198a0b4-0000-7e6f-8a9b-0c1d2e3f4a5d', label: null })]);
    const html = renderToStaticMarkup(wrap(<MeetingLinks meetingId="m1" isRecorder />));
    expect(html).toContain(en.meetings.links.kindProject);
    expect(html.match(/data-testid="meeting-link"/g)).toHaveLength(1);
    expect(html.match(new RegExp(`>${en.meetings.links.remove}<`, 'g'))).toHaveLength(1);
    // The project's name is read by its own query; until then the line says unnamed and never an id.
    expect(html.replace(/<[^>]*>/g, ' ')).not.toContain('0198a0b4');
    expect(html).not.toContain(en.meetings.links.addProject);
  });

  it('says there is no link yet, and never shows an id for an unnamed target', () => {
    client.current.setQueryData(['meetings', 'links', 'list'], [link({ label: null, targetId: '0198a0b4-0000-7e6f-8a9b-0c1d2e3f4a5c' })]);
    const html = renderToStaticMarkup(wrap(<MeetingLinks meetingId="m1" isRecorder={false} />));
    expect(html).toContain(en.meetings.links.unnamed);
    expect(html.replace(/<[^>]*>/g, ' ')).not.toContain('0198a0b4');
    client.current.setQueryData(['meetings', 'links', 'list'], []);
    expect(renderToStaticMarkup(wrap(<MeetingLinks meetingId="m1" isRecorder />))).toContain(en.meetings.links.none);
  });
});

describe('LinkedMeetings', () => {
  const asRole = (role: string) => client.current.setQueryData(['org', 'get'], { role, members: [] });
  const row = (over: Partial<MeetingOfTarget>): MeetingOfTarget => ({ linkId: 'k1', meetingId: 'm1', title: 'Họp báo giá', startedAt: '2026-11-10T03:00:00.000Z', status: 'ready', visibility: 'org', recorderUserId: 'u1', ...over }) as MeetingOfTarget;

  it('lists the meetings the server returned, each as a link to the meeting', () => {
    asRole('member');
    client.current.setQueryData(['meetings', 'links', 'byTarget'], [row({}), row({ linkId: 'k2', meetingId: 'm2', title: 'Họp kỹ thuật', visibility: 'attendees' })]);
    const html = renderToStaticMarkup(wrap(<LinkedMeetings kind="deal" targetId="d1" />));
    expect(html).toContain('Họp báo giá');
    expect(html).toContain('Họp kỹ thuật');
    expect(html.match(/data-testid="linked-meeting"/g)).toHaveLength(2);
    expect(html).toContain('href="/o/$slug/meetings/$id"');
  });

  it("shows each meeting's published-decision and open-item counts as the project's card does, and nothing for an answer without them or with zeros (L47)", () => {
    asRole('member');
    client.current.setQueryData(['meetings', 'links', 'byTarget'], [
      row({ decisions: 3, openItems: 2 }),
      row({ linkId: 'k2', meetingId: 'm2', title: 'Họp không có số', decisions: 0, openItems: 0 }),
      row({ linkId: 'k3', meetingId: 'm3', title: 'Họp bản cũ' }),
    ]);
    const html = renderToStaticMarkup(wrap(<LinkedMeetings kind="party" targetId="p1" />));
    expect(html).toContain('3 decisions');
    expect(html).toContain('2 open items');
    // A zero count and an answer from an older server (no counts at all) draw no chip.
    expect(html.match(/ decisions</g)).toHaveLength(1);
    expect(html.match(/ open items</g)).toHaveLength(1);
    expect(html).toContain('Họp không có số');
    expect(html).toContain('Họp bản cũ');
  });

  it('draws nothing but the empty line when the server returned no row (a meeting the viewer may not read is no row, and its title is nowhere)', () => {
    asRole('member');
    client.current.setQueryData(['meetings', 'links', 'byTarget'], []);
    const html = renderToStaticMarkup(wrap(<LinkedMeetings kind="party" targetId="p1" />));
    expect(html).toContain(en.meetings.links.forTargetEmpty);
    expect(html).not.toContain('Họp báo giá');
    expect(html).not.toContain('data-testid="linked-meeting"');
  });

  it('offers the question box about this customer only when a meeting is listed and the server answered the box status, on a deal and on a contact (#5980)', () => {
    asRole('member');
    const status = { enabled: true, reason: null, estimate: { inputTokens: 6800, outputTokens: 600, cost: '0.0294' } };
    client.current.setQueryData(['meetings', 'links', 'byTarget'], [row({})]);
    // No answer of the box status yet: no box (a deployment whose API does not know it shows nothing, not a broken form).
    client.current.removeQueries({ queryKey: ['meetings', 'ask', 'status'] });
    expect(renderToStaticMarkup(wrap(<LinkedMeetings kind="deal" targetId="d1" />))).not.toContain('data-testid="meeting-ask-customer"');
    client.current.setQueryData(['meetings', 'ask', 'status'], status);
    for (const kind of ['deal', 'party'] as const) {
      const html = renderToStaticMarkup(wrap(<LinkedMeetings kind={kind} targetId="x1" />));
      expect(html).toContain('data-testid="meeting-ask-customer"');
      // Static markup writes an apostrophe as an entity.
      expect(html).toContain(en.meetings.askCustomer.label.split("'").join('&#x27;'));
      expect(html).toContain(en.meetings.askCustomer.hint);
      expect(html).toContain(`>${en.meetings.ask.submit}<`);
    }
    // No meeting listed: nothing to ask about, so no box.
    client.current.setQueryData(['meetings', 'links', 'byTarget'], []);
    expect(renderToStaticMarkup(wrap(<LinkedMeetings kind="party" targetId="x1" />))).not.toContain('data-testid="meeting-ask-customer"');
    // With Vy not allowed the box says why and offers the plain list, not the model.
    client.current.setQueryData(['meetings', 'links', 'byTarget'], [row({})]);
    client.current.setQueryData(['meetings', 'ask', 'status'], { enabled: false, reason: 'paused', estimate: null });
    const blocked = renderToStaticMarkup(wrap(<LinkedMeetings kind="party" targetId="x1" />));
    expect(blocked).toContain(en.meetings.ask.blocked.paused);
    expect(blocked).toContain(`>${en.meetings.ask.submitSearch}<`);
    client.current.removeQueries({ queryKey: ['meetings', 'ask', 'status'] });
  });

  it('offers the box in an Inbox thread only when the thread\'s customer has a meeting the member reads, and not to a viewer (#5980 step 2)', () => {
    const status = { enabled: true, reason: null, estimate: { inputTokens: 6800, outputTokens: 600, cost: '0.0294' } };
    asRole('member');
    client.current.setQueryData(['meetings', 'ask', 'status'], status);
    client.current.setQueryData(['meetings', 'links', 'byTarget'], [row({})]);
    const html = renderToStaticMarkup(wrap(<MeetingAskThread conversationId="c1" partyId="p1" />));
    expect(html).toContain('data-testid="meeting-ask-customer"');
    expect(html).toContain(en.meetings.askCustomer.hint);
    // No meeting of the customer that this member reads: no box.
    client.current.setQueryData(['meetings', 'links', 'byTarget'], []);
    expect(renderToStaticMarkup(wrap(<MeetingAskThread conversationId="c1" partyId="p1" />))).not.toContain('data-testid="meeting-ask-customer"');
    // The server answers owners, admins and members only: a viewer sees no box.
    client.current.setQueryData(['meetings', 'links', 'byTarget'], [row({})]);
    asRole('viewer');
    expect(renderToStaticMarkup(wrap(<MeetingAskThread conversationId="c1" partyId="p1" />))).not.toContain('data-testid="meeting-ask-customer"');
    client.current.removeQueries({ queryKey: ['meetings', 'ask', 'status'] });
  });

  it('draws nothing for a viewer: the server answers members and above, so no refusal is shown on a contact or deal panel', () => {
    asRole('viewer');
    client.current.setQueryData(['meetings', 'links', 'byTarget'], [row({})]);
    expect(renderToStaticMarkup(wrap(<LinkedMeetings kind="party" targetId="p1" />))).toBe('');
  });
});

describe('ProjectMeetingsCard (#5887)', () => {
  const asRole = (role: string) => client.current.setQueryData(['org', 'get'], { role, members: [] });
  const row = (over: Partial<ProjectMeeting>): ProjectMeeting => ({ meetingId: 'm1', title: 'Họp khởi động dự án', startedAt: '2026-11-10T03:00:00.000Z', visibility: 'org', decisions: 2, openItems: 3, ...over });

  it('lists the meetings the server returned, each a link to the meeting with its counts', () => {
    asRole('member');
    client.current.setQueryData(['meetings', 'links', 'projectCard'], [row({}), row({ meetingId: 'm2', title: 'Họp tuần', decisions: 0, openItems: 0 })]);
    const html = renderToStaticMarkup(wrap(<ProjectMeetingsCard projectId="pr1" />));
    expect(html).toContain(en.meetings.links.forProject);
    expect(html).toContain('Họp khởi động dự án');
    expect(html).toContain('Họp tuần');
    expect(html.match(/data-testid="project-meeting"/g)).toHaveLength(2);
    expect(html).toContain('2 decisions');
    expect(html).toContain('3 open items');
    // A count of zero is not drawn as a badge.
    expect(html.match(/ decisions/g)).toHaveLength(1);
    expect(html).toContain('href="/o/$slug/meetings/$id"');
  });

  it('draws nothing when the server returned no row (a meeting the viewer may not read is no row), and nothing for a viewer', () => {
    asRole('member');
    client.current.setQueryData(['meetings', 'links', 'projectCard'], []);
    expect(renderToStaticMarkup(wrap(<ProjectMeetingsCard projectId="pr1" />))).toBe('');
    asRole('viewer');
    client.current.setQueryData(['meetings', 'links', 'projectCard'], [row({})]);
    expect(renderToStaticMarkup(wrap(<ProjectMeetingsCard projectId="pr1" />))).toBe('');
  });

  it('has its words in both languages', async () => {
    const { vi: viMessages } = await import('../src/i18n/messages/vi.ts').then((m) => ({ vi: m.vi }));
    for (const key of ['forProject', 'projectDecisions', 'projectOpen', 'projectLabel', 'projectPlaceholder', 'addProject', 'kindProject'] as const) {
      expect(en.meetings.links[key]).toBeTruthy();
      expect(viMessages.meetings.links[key]).toBeTruthy();
    }
    expect(en.kernelErrors.codes.MEETING_HAS_PROJECT).toBeTruthy();
    expect(viMessages.kernelErrors.codes.PROJECT_LINK_UNAVAILABLE).toBeTruthy();
  });
});
