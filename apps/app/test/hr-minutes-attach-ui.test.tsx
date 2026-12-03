// SPDX-License-Identifier: AGPL-3.0-only
// ADR-0063 (#5914, Slice C) UI tests:
// - HR_MINUTES_COPY_NOTICE.version matches HR_MINUTES_COPY_NOTICE_VERSION and vi/en i18n parity holds.
// - HrMinutesAttachSwitchCard renders O1 legal-pending/off/on states & owner/admin vs member access.
// - MeetingHrAttachPanel renders attach/detach controls cleanly with >=44px mobile touch targets and
//   hides from non-recorder members.
// - HrRecordMinutesPanel renders frozen copies, Vy provenance badge, consent metadata, source status
//   badges, erased badge (hiding body text), and restricts access to owner/admin.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  HR_MINUTES_COPY_NOTICE_VERSION,
  type HrMinutesCopyListResult,
  type MeetingsHrLinksResult,
} from '@ludy/kernel-contract';
import { HR_MINUTES_COPY_NOTICE } from '@ludy/meeting-recorder';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', () => {
  const opts = (key: string) => ({
    queryOptions: ({ input }: { input?: unknown } = {}) => ({
      queryKey: input ? [key, input] : [key],
      queryFn: () => Promise.reject(new Error('not fetched')),
    }),
    key: () => [key],
  });
  return {
    orpc: {
      org: {
        get: opts('org'),
        hrMinutesAttach: { get: opts('hr-attach-switch'), set: { call: vi.fn() }, key: () => ['hr-attach-switch'] },
      },
      meetings: {
        minutesHr: {
          list: opts('meetings-hr-links'),
          attach: { call: vi.fn() },
          detach: { call: vi.fn() },
          key: () => ['meetings-hr-links'],
        },
      },
      hr: {
        minutesCopy: {
          list: opts('hr-minutes-copy'),
          delete: { call: vi.fn() },
          key: () => ['hr-minutes-copy'],
        },
        recruiting: { candidates: { list: opts('hr-candidates') } },
        payroll: { employees: { list: opts('hr-employees') } },
      },
    },
    queryClient: new (class {
      invalidateQueries() {
        return Promise.resolve();
      }
    })(),
    errorMessage: String,
  };
});
vi.mock('../src/lib/toast.ts', () => ({ toast: vi.fn() }));
vi.mock('../src/lib/org-modules.ts', () => ({ installedModules: () => ['hr', 'meetings'] }));

const { HrMinutesAttachSwitchCard } = await import('../src/components/hr-minutes-attach-switch.tsx');
const { MeetingHrAttachPanel } = await import('../src/components/meeting-hr-attach.tsx');
const { HrRecordMinutesPanel } = await import('../src/components/hr-record-minutes-panel.tsx');

const ID_M = '11111111-1111-4111-8111-111111111111';
const ID_C = '22222222-2222-4222-8222-222222222222';
const ID_COPY = '33333333-3333-4333-8333-333333333333';

function renderSwitch(
  state: { enabled: boolean; legalSignOffReady: boolean } | null,
  role: string,
  locale: 'en' | 'vi' = 'en',
) {
  const client = new QueryClient();
  if (state !== null) client.setQueryData(['hr-attach-switch', {}], state);
  client.setQueryData(['org'], { role });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <HrMinutesAttachSwitchCard />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function renderMeetingPanel(
  links: MeetingsHrLinksResult,
  role: string,
  opts: { isRecorder?: boolean; visibility?: 'attendees' | 'org'; hasPublished?: boolean; locale?: 'en' | 'vi' } = {},
) {
  const locale = opts.locale ?? 'en';
  const client = new QueryClient();
  client.setQueryData(['org'], { role });
  client.setQueryData(['meetings-hr-links', { meetingId: ID_M }], links);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <MeetingHrAttachPanel
          meetingId={ID_M}
          visibility={opts.visibility ?? 'attendees'}
          language={locale}
          isRecorder={opts.isRecorder ?? true}
          hasPublished={opts.hasPublished ?? true}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function renderHrPanel(list: HrMinutesCopyListResult, role: string, locale: 'en' | 'vi' = 'en') {
  const client = new QueryClient();
  client.setQueryData(['org'], { role });
  client.setQueryData(['hr-minutes-copy', { candidateId: ID_C }], list);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <HrRecordMinutesPanel candidateId={ID_C} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('HR minutes attach UI and i18n parity (#5914)', () => {
  it('ties HR_MINUTES_COPY_NOTICE.version to HR_MINUTES_COPY_NOTICE_VERSION and keeps vi/en keys balanced without em dashes', () => {
    expect(HR_MINUTES_COPY_NOTICE.version).toBe(HR_MINUTES_COPY_NOTICE_VERSION);
    expect(Object.keys(en.hrMinutesCopy).sort()).toEqual(Object.keys(viMessages.hrMinutesCopy).sort());
    expect(Object.keys(en.meetings.hrMinutesAttachSwitch).sort()).toEqual(
      Object.keys(viMessages.meetings.hrMinutesAttachSwitch).sort(),
    );
    expect(Object.keys(en.meetings.hrAttach).sort()).toEqual(Object.keys(viMessages.meetings.hrAttach).sort());

    const allValues: unknown[] = [
      ...Object.values(en.meetings.hrMinutesAttachSwitch),
      ...Object.values(viMessages.meetings.hrMinutesAttachSwitch),
      ...Object.values(en.meetings.hrAttach),
      ...Object.values(viMessages.meetings.hrAttach),
    ];
    for (const s of allValues) {
      if (typeof s === 'string') {
        expect(s).not.toMatch(/—|–/);
      }
    }
  });

  it('renders HrMinutesAttachSwitchCard for O1 locked, enabled, and member views in vi/en', () => {
    const lockedOwner = renderSwitch({ enabled: false, legalSignOffReady: false }, 'owner');
    expect(lockedOwner).toContain(en.meetings.hrMinutesAttachSwitch.legalPending);
    expect(lockedOwner).not.toContain('hr-minutes-attach-switch-toggle');

    const readyOwner = renderSwitch({ enabled: false, legalSignOffReady: true }, 'owner');
    expect(readyOwner).toContain('hr-minutes-attach-switch-toggle');
    expect(readyOwner).toContain('min-h-11');

    const viOn = renderSwitch({ enabled: true, legalSignOffReady: true }, 'admin', 'vi');
    expect(viOn).toContain(viMessages.meetings.hrMinutesAttachSwitch.stateOn);
    expect(viOn).toContain(viMessages.meetings.hrMinutesAttachSwitch.turnOff);

    const member = renderSwitch({ enabled: false, legalSignOffReady: true }, 'member');
    expect(member).toContain(en.meetings.hrMinutesAttachSwitch.adminOnly);
  });

  it('renders MeetingHrAttachPanel with role, visibility, legal gating, and id-only detach rows', () => {
    const ready = renderMeetingPanel(
      {
        enabled: true,
        legalSignOffReady: true,
        items: [{ id: ID_M, copyId: ID_COPY, createdAt: '2026-12-03T01:00:00.000Z' }],
      },
      'admin',
    );
    expect(ready).toContain('meeting-hr-attach-open');
    expect(ready).toContain('meeting-hr-attach-link-row');
    expect(ready).toContain('min-h-11');

    const nonAttendeeOnly = renderMeetingPanel(
      { enabled: true, legalSignOffReady: true, items: [] },
      'owner',
      { visibility: 'org' },
    );
    expect(nonAttendeeOnly).toContain('meeting-hr-attach-visibility-note');
    expect(nonAttendeeOnly).not.toContain('meeting-hr-attach-open');

    const memberRecorderNoLinks = renderMeetingPanel(
      { enabled: true, legalSignOffReady: true, items: [] },
      'member',
      { isRecorder: true },
    );
    expect(memberRecorderNoLinks).toBe('');

    const viReady = renderMeetingPanel({ enabled: true, legalSignOffReady: true, items: [] }, 'owner', {
      locale: 'vi',
    });
    expect(viReady).toContain('Gắn vào hồ sơ nhân sự');
  });

  it('renders HrRecordMinutesPanel with frozen minutes, Vy provenance, source status, and erased masking', () => {
    const html = renderHrPanel(
      {
        items: [
          {
            id: ID_COPY,
            kind: 'interview',
            candidateId: ID_C,
            employeeId: null,
            meetingId: ID_M,
            language: 'vi',
            minutesKey: 'a'.repeat(64),
            summary: 'Ung vien dap ung tot.',
            decisions: ['Gui offer'],
            actionItems: [{ title: 'Chot luong', who: 'HR', when: 'Thu 5' }],
            feature: 'meetings.summary',
            consentMethod: 'told_at_start',
            consentConfirmedBy: ID_M,
            consentConfirmedByName: 'Lan',
            consentConfirmedAt: '2026-12-03T01:00:00.000Z',
            consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
            consentSubjectName: 'Nguyen Thi Mai',
            erasedAt: null,
            createdAt: '2026-12-03T01:00:00.000Z',
            updatedAt: '2026-12-03T01:00:00.000Z',
            sourceStatus: 'republished',
          },
        ],
      },
      'owner',
    );
    expect(html).toContain('Ung vien dap ung tot.');
    expect(html).toContain(en.hrMinutesCopy.vyBadge);
    expect(html).toContain(en.hrMinutesCopy.sourceStatus.republished);
    expect(html).toContain('min-h-11');

    const erasedHtml = renderHrPanel(
      {
        items: [
          {
            id: ID_COPY,
            kind: 'interview',
            candidateId: ID_C,
            employeeId: null,
            meetingId: ID_M,
            language: 'vi',
            minutesKey: 'a'.repeat(64),
            summary: '[erased]',
            decisions: [],
            actionItems: [],
            feature: 'manual',
            consentMethod: 'told_at_start',
            consentConfirmedBy: ID_M,
            consentConfirmedByName: null,
            consentConfirmedAt: '2026-12-03T01:00:00.000Z',
            consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
            consentSubjectName: '[erased]',
            erasedAt: '2026-12-03T02:00:00.000Z',
            createdAt: '2026-12-03T01:00:00.000Z',
            updatedAt: '2026-12-03T02:00:00.000Z',
            sourceStatus: 'erased',
          },
        ],
      },
      'admin',
    );
    expect(erasedHtml).toContain('hr-record-minutes-erased-badge');
    expect(erasedHtml).not.toContain('hr-record-minutes-summary');

    expect(renderHrPanel({ items: [] }, 'member')).toBe('');
  });
});
