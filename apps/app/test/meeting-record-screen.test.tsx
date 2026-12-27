// SPDX-License-Identifier: AGPL-3.0-only
// The in-app recorder screen before anything is recorded (AI Meeting Notes M7, #2581): recording cannot start without the
// consent confirmation, the video box is off by default, and the screen says it works with AI off (Vy does nothing here). Rendered on the server.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { RECORDING_NOTICE } from '@ludy/meeting-recorder';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: String, uploadMeetingMedia: vi.fn(), sendLiveChunk: vi.fn(), assembleLivePieces: vi.fn() };
});
// The screen mounts the claim of an import's copied audio (C1, #3173), which asks whether the meetings module is installed.
vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: ['kernel', 'meetings'] }) }));
vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => createElement('a', { href: to }, children),
  };
});

const { MeetingRecordPage } = await import('../src/routes/meeting-record.tsx');

const render = (policy?: 'standard' | 'strict') => {
  client.current.clear();
  if (policy) client.current.setQueryData(['meetings', 'consentPolicy', 'get'], { policy });
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale="en" messages={catalog('en')}>
        <MeetingRecordPage />
      </IntlProvider>
    </QueryClientProvider>,
  );
};

describe('MeetingRecordPage before recording', () => {
  it('hides the consent box by default (standard policy, #9908) and disables Start only while title is blank', () => {
    const html = render();
    const button = /<button[^>]*>[^<]*Start recording<\/button>/.exec(html)?.[0] ?? '';
    expect(button).toContain('disabled');
    expect(html).not.toContain('id="record-consent-method"');
    expect(html).not.toContain('id="record-consent-agreed"');
    expect(html).not.toContain(en.meetings.form.consentConfirmCheckbox);
    expect(html).not.toContain(RECORDING_NOTICE.text.vi);
  });

  it('shows the written-consent box and recording notice kit under strict policy (#3159, #3160, #9908)', () => {
    const html = render('strict');
    const button = /<button[^>]*>[^<]*Start recording<\/button>/.exec(html)?.[0] ?? '';
    expect(button).toContain('disabled');
    expect(html).toContain('id="record-consent-method"');
    expect(html).toContain('id="record-consent-agreed"');
    expect(html).toContain('data-testid="consent-strict-note"');
    expect(html).toContain(en.meetings.form.consentConfirmCheckbox);
    expect(html).toContain(en.meetings.form.consentMethod);
    expect(html).toContain(en.meetings.form.consentNotice);
    expect(html).not.toContain('value="told_at_start"');
    expect(html).toContain(RECORDING_NOTICE.text.vi);
    expect(html).toContain(en.meetings.form.noticeCopy);
    expect(html).toContain(en.meetings.form.noticeShowEn);
    expect(html).toContain(en.meetings.form.noticeDraft);
    expect(html).not.toContain('#2585');
    expect(html).toContain(en.meetings.form.inCallChat);
  });

  it('offers "record video too", unticked by default', () => {
    const html = render();
    expect(html).toContain(en.meetings.record.withVideo);
    expect(/id="record-video"[^>]*aria-checked="true"/.test(html)).toBe(false);
  });

  it('offers "Ghi chú trực tiếp" with its hint, unticked by default', () => {
    const html = render();
    expect(html).toContain(en.meetings.record.liveNotes);
    expect(html).toContain(en.meetings.record.liveNotesHint);
    expect(/id="record-live-notes"[^>]*aria-checked="true"/.test(html)).toBe(false);
  });

  it('says nothing here uses AI', () => {
    const html = render();
    expect(html).toContain('recording works with AI off');
  });
});
