// SPDX-License-Identifier: AGPL-3.0-only
// The follow-up email dialog of a meeting (L3, #2590): the recorder of a meeting with a shared summary gets the button, nobody else does; the draft shows the shared facts and
// the fixed words, the suggested recipients (those who already got it marked, unticked), the sends left, and a send that waits for the recorder's click. Rendered on the server.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { FollowupDraft, FollowupNoteStatus, FollowupStyle, MeetingResults as Results } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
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

const { FollowupForm, bilingualAfterLoadError, stageAfterLoadError, versionAfterLoadError } = await import('../src/components/meeting-followup.tsx');
const { MeetingResults } = await import('../src/components/meeting-results.tsx');

const DRAFT: FollowupDraft = {
  meetingId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b',
  lang: 'vi',
  org: 'Công ty Tiên Phong',
  factsKey: 'k',
  facts: { summary: 'Chốt báo giá tuần này.', decisions: ['Giữ giá cũ'], items: [{ title: 'Gửi báo giá', who: 'An', when: 'thứ sáu' }] },
  words: { subject: 'Tóm tắt cuộc họp 12/11/2026', greeting: 'Xin chào,', lead: 'Cảm ơn mọi người.', closing: 'Cảm ơn.' },
  recipients: [
    { kind: 'attendee', id: 'u1', name: 'Chị Lan', email: 'lan@example.test', alreadySent: false },
    { kind: 'party', id: 'p1', name: 'Công ty Khách', email: 'khach@example.test', alreadySent: true },
  ],
  sendsLeft: 2,
};

function form(
  draft: FollowupDraft,
  locale: 'en' | 'vi' = 'en',
  opts: { initialStyle?: FollowupStyle; noteStatus?: FollowupNoteStatus | null; versionLanguage?: 'vi' | 'en'; bilingual?: boolean } = {},
) {
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <FollowupForm
          draft={draft}
          initialStyle={opts.initialStyle ?? 'structured'}
          noteStatus={opts.noteStatus ?? null}
          versionLanguage={opts.versionLanguage}
          bilingual={opts.bilingual}
          onStageChange={() => {}}
          onVersionLanguageChange={() => {}}
          onBilingualChange={() => {}}
          onSent={() => {}}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('FollowupForm', () => {
  it('shows the shared facts, the fixed words, the recipients and the sends left, and says nothing is sent before the click', () => {
    const html = form(DRAFT);
    expect(html).toContain(en.meetings.followup.note);
    expect(html).toContain('Chốt báo giá tuần này.');
    expect(html).toContain('Giữ giá cũ');
    expect(html).toContain('Gửi báo giá');
    expect(html).toContain('Tóm tắt cuộc họp 12/11/2026');
    expect(html).toContain('Chị Lan');
    expect(html).toContain('lan@example.test');
    // The contact who already got it is marked and not ticked, so the send is to one person and asks no repeat tick yet.
    expect(html).toContain(en.meetings.followup.alreadySent);
    expect(html).toContain('Send to 1');
    expect(html).toContain('2 sends left');
    expect(html).not.toContain(en.meetings.followup.reviewed);
    expect(html).toContain('data-testid="followup-wording"');
  });

  it('keeps the send closed when the meeting has no sends left, and says so', () => {
    const html = form({ ...DRAFT, sendsLeft: 0 });
    expect(html).toContain(en.meetings.followup.limitReached);
    expect(html).toMatch(/<button[^>]*disabled[^>]*data-testid="followup-send"|<button[^>]*data-testid="followup-send"[^>]*disabled/);
  });

  it('shows unpublished draft notice and confirmation checkbox for draft stage, and stage switcher when both exist', () => {
    const html = form({ ...DRAFT, stage: 'draft', hasPublished: false, hasDraft: true, recipients: [] });
    expect(html).toContain('data-testid="followup-unpublished-notice"');
    expect(html).toContain('data-testid="followup-confirm-unpublished"');
    expect(html).toContain(en.meetings.followup.confirmUnpublished);
    expect(html).toContain(en.meetings.followup.noRecipientsDraft);
    expect(html).not.toContain('data-testid="followup-stage-switch"');
    // Send stays disabled until unpublished confirmation and recipients are provided.
    expect(html).toMatch(/<button[^>]*disabled[^>]*data-testid="followup-send"|<button[^>]*data-testid="followup-send"[^>]*disabled/);

    const bothHtml = form({ ...DRAFT, stage: 'published', hasPublished: true, hasDraft: true });
    expect(bothHtml).toContain('data-testid="followup-stage-switch"');
    expect(bothHtml).toContain('data-testid="followup-stage-published"');
    expect(bothHtml).toContain('data-testid="followup-stage-draft"');
    expect(bothHtml).not.toContain('data-testid="followup-unpublished-notice"');
  });

  it('supports personal_note style with editable textarea even when AI is off, disabled reason when budget spent, and click-only Vy button when enabled', () => {
    const offHtml = form(DRAFT, 'en', {
      initialStyle: 'personal_note',
      noteStatus: { meetingId: DRAFT.meetingId, enabled: false, reason: 'off' },
    });
    expect(offHtml).toContain('data-testid="followup-note-body"');
    expect(offHtml).toContain('data-testid="followup-note-ai-off"');
    expect(offHtml).not.toContain('data-testid="followup-note-generate"');

    const budgetHtml = form(DRAFT, 'en', {
      initialStyle: 'personal_note',
      noteStatus: { meetingId: DRAFT.meetingId, enabled: false, reason: 'budget' },
    });
    expect(budgetHtml).toContain('data-testid="followup-note-generate"');
    expect(budgetHtml).toContain('data-testid="followup-note-disabled-reason"');
    expect(budgetHtml).toContain(en.meetings.followup.noteAiStatus.budget);
    expect(budgetHtml).toMatch(/<button[^>]*disabled[^>]*data-testid="followup-note-generate"|<button[^>]*data-testid="followup-note-generate"[^>]*disabled/);

    const enabledHtml = form(DRAFT, 'vi', {
      initialStyle: 'personal_note',
      noteStatus: { meetingId: DRAFT.meetingId, enabled: true, reason: null },
    });
    expect(enabledHtml).toContain(viMessages.meetings.followup.noteButton);
    expect(enabledHtml).toContain('data-testid="followup-note-body"');
    expect(enabledHtml).not.toContain('data-testid="followup-review"');
  });

  it('shows the minutes beside the text in both layouts, and the footer that is added when sent in the personal note (#7189)', () => {
    const structured = form(DRAFT, 'en', { initialStyle: 'structured' });
    const personal = form(DRAFT, 'en', { initialStyle: 'personal_note' });
    for (const html of [structured, personal]) {
      expect(html).toContain('data-testid="followup-facts"');
      expect(html).toContain('Chốt báo giá tuần này.');
      expect(html).toContain('Giữ giá cũ');
      expect(html).toContain('Gửi báo giá');
      expect(html).toContain('thứ sáu');
    }
    // The structured mail repeats the facts, the personal note does not: each panel says which, and only the personal note shows the footer the mail gets.
    expect(structured).toContain(en.meetings.followup.factsNote);
    expect(structured).not.toContain(en.meetings.followup.factsCompare);
    expect(personal).toContain(en.meetings.followup.factsCompare);
    expect(personal).not.toContain(en.meetings.followup.factsNote);
    expect(personal).toContain('data-testid="followup-footer"');
    expect(personal).toContain('Thư này được gửi qua Ludy bởi người tổ chức cuộc họp.');
    expect(structured).not.toContain('data-testid="followup-footer"');
    // The footer is in the language of the mail, not of the screen.
    const english = form({ ...DRAFT, lang: 'en' }, 'vi', { initialStyle: 'personal_note' });
    expect(english).toContain('This message was sent through Ludy by the person who recorded the meeting.');
    expect(english).not.toContain('Thư này được gửi qua');
  });

  it('is in Vietnamese when asked, and both languages carry every key of the dialog', () => {
    expect(form(DRAFT, 'vi')).toContain(viMessages.meetings.followup.note);
    expect(Object.keys(en.meetings.followup).sort()).toEqual(Object.keys(viMessages.meetings.followup).sort());
    expect(Object.keys(en.meetings.followup.wording).sort()).toEqual(Object.keys(viMessages.meetings.followup.wording).sort());
    expect(Object.keys(en.meetings.followup.noteAiStatus).sort()).toEqual(Object.keys(viMessages.meetings.followup.noteAiStatus).sort());
    expect(Object.keys(en.meetings.followup.noteState).sort()).toEqual(Object.keys(viMessages.meetings.followup.noteState).sort());
  });

  it('shows a version language toggle with 44px targets only for published stage when availableVersions exist (#5225)', () => {
    expect(form(DRAFT)).not.toContain('data-testid="followup-version-switch"');
    expect(form({ ...DRAFT, stage: 'draft', availableVersions: ['en'] })).not.toContain('data-testid="followup-version-switch"');

    const withVersion = form({ ...DRAFT, stage: 'published', availableVersions: ['en'] }, 'vi');
    expect(withVersion).toContain('data-testid="followup-version-switch"');
    expect(withVersion).toContain('data-testid="followup-version-original"');
    expect(withVersion).toContain('data-testid="followup-version-en"');
    expect(withVersion).toContain('min-h-11');
    expect(withVersion).toContain(viMessages.meetings.followup.versionOriginal);
    expect(withVersion).toContain('English');

    const selectedEn = form(
      { ...DRAFT, stage: 'published', lang: 'en', availableVersions: ['en'] },
      'en',
      { versionLanguage: 'en' },
    );
    expect(selectedEn).toMatch(/<button[^>]*aria-pressed="true"[^>]*data-testid="followup-version-en"|<button[^>]*data-testid="followup-version-en"[^>]*aria-pressed="true"/);
    expect(withVersion).toContain('data-testid="followup-version-bilingual"');
    expect(withVersion).toContain(viMessages.meetings.followup.versionBilingual);

    const bilingualHtml = form(
      {
        ...DRAFT,
        stage: 'published',
        bilingual: true,
        availableVersions: ['en'],
        secondary: {
          lang: 'en',
          facts: { summary: 'Quote agreed this week.', decisions: ['Keep old price'], items: [{ title: 'Send quote', who: 'An', when: 'Friday' }] },
        },
      },
      'en',
      { bilingual: true },
    );
    expect(bilingualHtml).toMatch(/<button[^>]*aria-pressed="true"[^>]*data-testid="followup-version-bilingual"|<button[^>]*data-testid="followup-version-bilingual"[^>]*aria-pressed="true"/);
    expect(bilingualHtml).toContain('data-testid="followup-facts-secondary"');
    expect(bilingualHtml).toContain('lang="en"');
    expect(bilingualHtml).toContain('Quote agreed this week.');
    expect(bilingualHtml).toContain('Keep old price');
    expect(bilingualHtml).toContain('Send quote');
  });
});

describe('the stage and version the dialog asks for after a failed load (#4479, #5225)', () => {
  it('falls back to the default stage when the chosen draft is gone (published in another tab), and keeps every other choice and error', () => {
    const gone = { code: 'NO_DRAFT_SUMMARY' };
    expect(stageAfterLoadError('draft', gone)).toBeUndefined();
    expect(stageAfterLoadError('published', gone)).toBe('published');
    expect(stageAfterLoadError(undefined, gone)).toBeUndefined();
    expect(stageAfterLoadError('draft', { code: 'FORBIDDEN' })).toBe('draft');
    expect(stageAfterLoadError('draft', new Error('network'))).toBe('draft');
    expect(stageAfterLoadError('draft', null)).toBe('draft');
  });

  it('resets versionLanguage when the published version is removed or stage falls back to draft', () => {
    expect(versionAfterLoadError('en', { code: 'MINUTES_VERSION_NOT_FOUND' })).toBeUndefined();
    expect(versionAfterLoadError('en', { code: 'MINUTES_VERSION_STAGE' })).toBeUndefined();
    // A version that lacks a part of the published minutes is refused by the server (#5784): the original is shown, and the screen says why.
    expect(versionAfterLoadError('en', { code: 'MINUTES_VERSION_INCOMPLETE' })).toBeUndefined();
    expect(versionAfterLoadError('en', { code: 'NO_PUBLISHED_SUMMARY' })).toBeUndefined();
    expect(versionAfterLoadError('en', { code: 'FORBIDDEN' })).toBe('en');
    expect(versionAfterLoadError(undefined, { code: 'MINUTES_VERSION_NOT_FOUND' })).toBeUndefined();
    expect(bilingualAfterLoadError(true, { code: 'MINUTES_VERSION_NOT_FOUND' })).toBe(false);
    expect(bilingualAfterLoadError(true, { code: 'MINUTES_VERSION_INCOMPLETE' })).toBe(false);
    expect(bilingualAfterLoadError(true, { code: 'MINUTES_VERSION_STAGE' })).toBe(false);
    expect(bilingualAfterLoadError(true, { code: 'NO_PUBLISHED_SUMMARY' })).toBe(false);
    expect(bilingualAfterLoadError(true, { code: 'FORBIDDEN' })).toBe(true);
    expect(bilingualAfterLoadError(false, { code: 'MINUTES_VERSION_NOT_FOUND' })).toBe(false);
  });
});

describe('the button on the meeting page', () => {
  const published = { id: 'r', feature: 'manual' as const, stage: 'published' as const, summary: 'Chốt báo giá.', decisions: [], tainted: false };
  const render = (results: Results) => {
    client.current.setQueryData(['meetings', 'results', 'get'], results);
    client.current.setQueryData(['meetings', 'results', 'summaryStatus'], { meetingId: 'm1', enabled: false });
    client.current.setQueryData(['org', 'get'], { members: [] });
    return renderToStaticMarkup(
      <QueryClientProvider client={client.current}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <MeetingResults meetingId="m1" readers={[]} />
        </IntlProvider>
      </QueryClientProvider>,
    );
  };
  it('is the recorder\'s alone, works for published or reviewed/manual unpublished draft, and stays hidden for unreviewed tainted draft', () => {
    expect(render({ meetingId: 'm1', transcriptDraft: 0, transcriptUnread: 0, transcriptUnreadKey: '', isRecorder: true, draft: null, published, items: [] })).toContain(en.meetings.followup.open);
    expect(render({ meetingId: 'm1', transcriptDraft: 0, transcriptUnread: 0, transcriptUnreadKey: '', isRecorder: false, draft: null, published, items: [] })).not.toContain(en.meetings.followup.open);
    expect(render({ meetingId: 'm1', transcriptDraft: 0, transcriptUnread: 0, transcriptUnreadKey: '', isRecorder: true, draft: { ...published, stage: 'draft', tainted: false }, published: null, items: [] })).toContain(en.meetings.followup.open);
    expect(render({ meetingId: 'm1', transcriptDraft: 0, transcriptUnread: 0, transcriptUnreadKey: '', isRecorder: true, draft: { ...published, stage: 'draft', tainted: true }, published: null, items: [] })).not.toContain(en.meetings.followup.open);
  });
});

describe('FollowupForm external-domain flag (#12169)', () => {
  // The disabled attribute itself (React writes `disabled=""`), not a `disabled:` utility class on the button.
  const SEND_DISABLED = /<button[^>]*\sdisabled=""[^>]*data-testid="followup-send"|<button[^>]*data-testid="followup-send"[^>]*\sdisabled=""/;
  const flaggedDraft: FollowupDraft = {
    ...DRAFT,
    internalDomains: ['example.test'],
    recipients: [
      { kind: 'attendee', id: 'u1', name: 'Chị Lan', email: 'lan@example.test', alreadySent: false, external: false },
      { kind: 'attendee', id: 'u2', name: 'Anh Hùng', email: 'hung@client.test', alreadySent: false, external: true },
      { kind: 'party', id: 'p1', name: 'Công ty Khách', email: 'khach@client.test', alreadySent: false, external: true },
    ],
  };

  it('labels every recipient the server flags, asks the tick of a reader only, and keeps the send closed until it is ticked', () => {
    const html = form(flaggedDraft);
    expect(html).toContain(en.meetings.followup.externalDomain);
    // The label is on the reader and on the linked contact.
    expect(html.split(`>${en.meetings.followup.externalDomain}<`).length - 1).toBe(2);
    expect(html).toContain('data-testid="followup-external-confirm"');
    expect(html).toContain(en.meetings.followup.confirmExternal);
    expect(html).toMatch(SEND_DISABLED);
    // One tick only: the reader on the org's domain and the linked contact ask none.
    expect(html.split('data-testid="followup-external-confirm"').length - 1).toBe(1);
  });

  it('keeps the send open for a linked contact on an outside domain: a label, no tick', () => {
    const html = form({ ...flaggedDraft, recipients: [flaggedDraft.recipients[0]!, flaggedDraft.recipients[2]!] });
    expect(html.split(`>${en.meetings.followup.externalDomain}<`).length - 1).toBe(1);
    expect(html).not.toContain('data-testid="followup-external-confirm"');
    expect(html).not.toMatch(SEND_DISABLED);
  });

  it('asks no tick when no recipient is flagged, and leaves the send open', () => {
    const html = form({ ...flaggedDraft, recipients: flaggedDraft.recipients.map((r) => ({ ...r, external: false })) });
    expect(html).not.toContain(en.meetings.followup.externalDomain);
    expect(html).not.toContain('data-testid="followup-external-confirm"');
    expect(html).not.toMatch(SEND_DISABLED);
  });

  it('reads a draft from a server that does not flag as before: no label, no extra tick', () => {
    const html = form(DRAFT);
    expect(html).not.toContain(en.meetings.followup.externalDomain);
    expect(html).not.toContain('data-testid="followup-external-confirm"');
  });

  it('has the label and the tick text in both languages', () => {
    expect(viMessages.meetings.followup.externalDomain).not.toBe('');
    expect(viMessages.meetings.followup.confirmExternal).not.toBe('');
    expect(form(flaggedDraft, 'vi')).toContain(viMessages.meetings.followup.externalDomain);
  });
});
