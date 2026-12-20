// SPDX-License-Identifier: AGPL-3.0-only
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { NotesMinutesAnswer, NotesMinutesStatus } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => {}, {
      get: (_target, prop) => {
        if (prop === 'queryKey' || prop === 'key') return () => path;
        if (prop === 'queryOptions') return (opts: { input?: unknown } = {}) => ({ queryKey: [...path, opts.input], queryFn: () => null });
        if (prop === 'call') return async () => null;
        return node([...path, String(prop)]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: String };
});

const {
  MeetingNotesMinutes,
  NotesMinutesBody,
  buildApplyPayload,
  draftVersionOf,
  isDraftChanged,
  isDraftExists,
  notesMinutesRunCodeOf,
} = await import('../src/components/meeting-notes-minutes.tsx');

const escaped = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const MEETING_ID = '11111111-1111-4111-8111-111111111111';
const RUN_ID = '22222222-2222-4222-8222-222222222222';

function renderBody(
  props: Partial<Parameters<typeof NotesMinutesBody>[0]> & { status: NotesMinutesStatus },
  locale: 'vi' | 'en' = 'vi',
): string {
  const qc = new QueryClient();
  client.current = qc;
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={qc}>
        <NotesMinutesBody
          meetingId={MEETING_ID}
          answer={undefined}
          running={false}
          writeError={null}
          applying={false}
          applied={false}
          applyError={null}
          onRun={() => {}}
          onApply={() => {}}
          {...props}
        />
      </QueryClientProvider>
    </I18nProvider>,
  );
}

describe('MeetingNotesMinutes (#5129)', () => {
  it('hides itself for non-recorders, recorded meetings with transcripts, and when Vy is off', () => {
    for (const reason of ['not_recorder', 'has_transcript', 'off'] as const) {
      const qc = new QueryClient();
      client.current = qc;
      qc.setQueryData(['meetings', 'notesMinutes', 'status', { meetingId: MEETING_ID }], {
        meetingId: MEETING_ID,
        available: false,
        reason,
        estimate: null,
      } satisfies NotesMinutesStatus);
      setActiveLocale('vi');
      const html = renderToStaticMarkup(
        <I18nProvider>
          <QueryClientProvider client={qc}>
            <MeetingNotesMinutes meetingId={MEETING_ID} />
          </QueryClientProvider>
        </I18nProvider>,
      );
      expect(html, `reason ${reason}`).toBe('');
    }
    const readyQc = new QueryClient();
    client.current = readyQc;
    readyQc.setQueryData(['meetings', 'notesMinutes', 'status', { meetingId: MEETING_ID }], {
      meetingId: MEETING_ID,
      available: true,
      reason: null,
      estimate: { inputTokens: 1800, outputTokens: 600, cost: null },
    } satisfies NotesMinutesStatus);
    setActiveLocale('vi');
    const readyHtml = renderToStaticMarkup(
      <I18nProvider>
        <QueryClientProvider client={readyQc}>
          <MeetingNotesMinutes meetingId={MEETING_ID} />
        </QueryClientProvider>
      </I18nProvider>,
    );
    expect(readyHtml).toContain('<button');
    expect(readyHtml).toContain(escaped(viMessages.meetings.notesMinutes.button));
  });

  it('shows blocked notes/redacted/forbidden/paused/budget messages without action button', () => {
    const cases: Array<[NotesMinutesStatus['reason'], string, 'vi' | 'en']> = [
      ['no_notes', viMessages.meetings.notesMinutes.blockedNoNotes, 'vi'],
      ['redacted', viMessages.meetings.notesMinutes.blockedRedacted, 'vi'],
      ['forbidden', en.meetings.notesMinutes.blockedForbidden, 'en'],
      ['paused', en.meetings.notesMinutes.blockedPaused, 'en'],
      ['budget', en.meetings.notesMinutes.blockedBudget, 'en'],
      // Told before Vy is asked, so no AI budget is spent on a proposal the apply would refuse (#5884).
      ['published', viMessages.meetings.notesMinutes.blockedPublished, 'vi'],
      ['published', en.meetings.notesMinutes.blockedPublished, 'en'],
    ];
    for (const [reason, message, locale] of cases) {
      const html = renderBody(
        {
          status: {
            meetingId: MEETING_ID,
            available: false,
            reason,
            estimate: null,
          },
        },
        locale,
      );
      expect(html).toContain(escaped(message));
      expect(html).not.toContain('<button');
    }
  });

  it('renders available CTA, cited drafted preview, dropped count, empty/failed states, and applied status', () => {
    const readyStatus: NotesMinutesStatus = {
      meetingId: MEETING_ID,
      available: true,
      reason: null,
      estimate: { inputTokens: 1800, outputTokens: 600, cost: null },
    };
    const readyHtml = renderBody({ status: readyStatus });
    expect(readyHtml).toContain('<button');
    expect(readyHtml).toContain(escaped(viMessages.meetings.notesMinutes.button));
    expect(readyHtml).toContain('2.400');

    const readyCostEn = renderBody({
      status: { ...readyStatus, estimate: { inputTokens: 1800, outputTokens: 600, cost: '0.0035' } },
    }, 'en');
    expect(readyCostEn).toContain('2,400 tokens (around 0.0035)');
    expect(readyCostEn).not.toContain('USD');

    const drafted: NotesMinutesAnswer = {
      state: 'drafted',
      runId: RUN_ID,
      errorCode: null,
      summary: 'Chot ngan sach 15.000.000 đ cho quy 4.',
      decisions: [{ text: 'Duyet goi 15.000.000 đ.', noteLine: 1 }],
      items: [{ title: 'Gui bao gia cho khach', who: 'Lan', when: 'thu Sau', noteLine: 2 }],
      dropped: 2,
    };
    const draftedHtml = renderBody({ status: readyStatus, answer: drafted, applied: true });
    expect(draftedHtml).toContain(escaped(viMessages.meetings.notesMinutes.fromVy));
    expect(draftedHtml).toContain('Chot ngan sach 15.000.000 đ cho quy 4.');
    expect(draftedHtml).toContain('Dòng ghi chú #1');
    expect(draftedHtml).toContain('Dòng ghi chú #2');
    expect(draftedHtml).toContain(escaped(viMessages.meetings.notesMinutes.applyButton));
    expect(draftedHtml).toContain(escaped(viMessages.meetings.notesMinutes.applied));

    const emptyHtml = renderBody({
      status: readyStatus,
      answer: { state: 'none', runId: null, errorCode: null, summary: '', decisions: [], items: [], dropped: 0 },
    });
    expect(emptyHtml).toContain(escaped(viMessages.meetings.notesMinutes.empty));

    const failedHtml = renderBody({
      status: readyStatus,
      answer: { state: 'failed', runId: null, errorCode: 'NOTES_MINUTES_UNPARSABLE', summary: '', decisions: [], items: [], dropped: 0 },
    });
    expect(failedHtml).toContain(escaped(viMessages.meetings.notesMinutes.codes.NOTES_MINUTES_UNPARSABLE));
    expect(notesMinutesRunCodeOf('UNKNOWN_CODE')).toBe('default');
  });

  it('sends the run id to the one apply command, never the proposal text, and nothing when the run stored nothing (#5787, #5789, #5884)', () => {
    const answer: NotesMinutesAnswer = {
      state: 'drafted',
      runId: RUN_ID,
      errorCode: null,
      summary: ' Chot gia ban Q4 ',
      decisions: [{ text: 'Chot gia ban Q4', noteLine: 1 }],
      items: [{ title: 'Gui bao gia', who: 'Lan', when: 'thu Sau', noteLine: 2 }],
      dropped: 0,
    };
    expect(buildApplyPayload(MEETING_ID, answer, false)).toEqual({ meetingId: MEETING_ID, runId: RUN_ID, replace: false });
    expect(JSON.stringify(buildApplyPayload(MEETING_ID, answer, false))).not.toContain('Chot gia');
    expect(buildApplyPayload(MEETING_ID, answer, true)?.replace).toBe(true);
    // The version of the draft the recorder was asked about goes back with a replace, and only with one (#5802 review).
    expect(buildApplyPayload(MEETING_ID, answer, true, 'v1')).toMatchObject({ replace: true, draftVersion: 'v1' });
    expect(buildApplyPayload(MEETING_ID, answer, false, 'v1')).not.toHaveProperty('draftVersion');
    expect(buildApplyPayload(MEETING_ID, answer, true)).not.toHaveProperty('draftVersion');
    // A run that stored nothing to copy has no id: nothing is sent.
    expect(buildApplyPayload(MEETING_ID, { ...answer, runId: null, summary: '', decisions: [], items: [] }, false)).toBeNull();
  });

  it('asks before it replaces the recorder\'s own draft, and words the refusal (#5789)', () => {
    const readyStatus: NotesMinutesStatus = { meetingId: MEETING_ID, available: true, reason: null, estimate: null };
    const drafted: NotesMinutesAnswer = {
      state: 'drafted',
      runId: RUN_ID,
      errorCode: null,
      summary: 'Chot ngan sach.',
      decisions: [],
      items: [],
      dropped: 0,
    };
    const refusal = { code: 'DRAFT_EXISTS', status: 409 };
    expect(isDraftExists(refusal)).toBe(true);
    expect(isDraftExists(new Error('x'))).toBe(false);
    expect(isDraftExists(null)).toBe(false);
    const plain = renderBody({ status: readyStatus, answer: drafted });
    expect(plain).not.toContain('notes-minutes-replace-warning');
    expect(plain).toContain(escaped(viMessages.meetings.notesMinutes.applyButton));
    const html = renderBody({ status: readyStatus, answer: drafted, applyError: refusal });
    expect(html).toContain('notes-minutes-replace-warning');
    expect(html).toContain(escaped(viMessages.meetings.notesMinutes.replaceWarning));
    expect(html).toContain(escaped(viMessages.meetings.notesMinutes.replaceButton));
    expect(html).not.toContain(escaped(viMessages.meetings.notesMinutes.applyButton));
  });

  it('asks again, with its own wording, when the draft changed after the recorder was asked, and reads the version off the refusal (#5802 review)', () => {
    const readyStatus: NotesMinutesStatus = { meetingId: MEETING_ID, available: true, reason: null, estimate: null };
    const drafted: NotesMinutesAnswer = { state: 'drafted', runId: RUN_ID, errorCode: null, summary: 'Chot ngan sach.', decisions: [], items: [], dropped: 0 };
    const exists = { code: 'DRAFT_EXISTS', status: 409, data: { draftVersion: 'abc123' } };
    const changed = { code: 'DRAFT_CHANGED', status: 409, data: { draftVersion: 'def456' } };
    expect(draftVersionOf(exists)).toBe('abc123');
    expect(draftVersionOf(changed)).toBe('def456');
    expect(draftVersionOf({ code: 'DRAFT_EXISTS' })).toBeUndefined();
    expect(draftVersionOf({ data: { draftVersion: 7 } })).toBeUndefined();
    expect(draftVersionOf({ data: { draftVersion: '' } })).toBeUndefined();
    expect(draftVersionOf(null)).toBeUndefined();
    expect(isDraftChanged(changed)).toBe(true);
    expect(isDraftChanged(exists)).toBe(false);
    expect(isDraftChanged(null)).toBe(false);
    const html = renderBody({ status: readyStatus, answer: drafted, applyError: changed });
    expect(html).toContain('notes-minutes-replace-warning');
    expect(html).toContain(escaped(viMessages.meetings.notesMinutes.replaceChangedWarning));
    expect(html).not.toContain(escaped(viMessages.meetings.notesMinutes.replaceWarning));
    expect(html).toContain(escaped(viMessages.meetings.notesMinutes.replaceButton));
  });

  it('labels the card by its title and links the replace and run buttons to their warning and estimate (#10467)', () => {
    const readyStatus: NotesMinutesStatus = { meetingId: MEETING_ID, available: true, reason: null, estimate: { inputTokens: 100, outputTokens: 50, cost: null } };
    const drafted: NotesMinutesAnswer = { state: 'drafted', runId: RUN_ID, errorCode: null, summary: 'Chot ngan sach.', decisions: [], items: [], dropped: 0 };
    const html = renderBody({ status: readyStatus, answer: drafted, applyError: { code: 'DRAFT_EXISTS', data: { draftVersion: 'v1' } } });
    const labelledBy = /aria-labelledby="([^"]+)"/.exec(html)?.[1];
    expect(labelledBy).toBeTruthy();
    expect(html).toContain(`id="${labelledBy}"`);
    const warningId = /id="([^"]+)"[^>]*data-testid="notes-minutes-replace-warning"/.exec(html)?.[1];
    expect(warningId).toBeTruthy();
    expect(html).toContain(`aria-describedby="${warningId}"`);
    const estimateId = /id="([^"]+)"[^>]*data-testid="notes-minutes-estimate"/.exec(html)?.[1];
    expect(estimateId).toBeTruthy();
    expect(html).toContain(`aria-describedby="${estimateId}"`);
    // A busy panel (a cleared write still settling) keeps the run and apply buttons disabled.
    const busyHtml = renderBody({ status: readyStatus, answer: drafted, busy: true });
    expect(/<button[^>]*data-testid="notes-minutes-run"[^>]*>/.exec(busyHtml)?.[0]).toContain('disabled');
    expect(/<button[^>]*data-testid="notes-minutes-apply"[^>]*>/.exec(busyHtml)?.[0]).toContain('disabled');
  });
});
