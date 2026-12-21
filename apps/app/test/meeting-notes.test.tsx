// SPDX-License-Identifier: AGPL-3.0-only
// "Ghi chú của tôi" and "Viết lại đầy đủ" on the meeting page (Meetings A5, #3163): the recorder's box saves with no AI; the button that asks Vy appears only when this system lets Vy
// summarize and there are saved notes; the expansion is read with the recorder's own lines and Vy's told apart, each of Vy's with the time of its transcript line.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { MinutesTemplateCopy, NotesPreview } from '@ludy/kernel-contract';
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
        if (prop === 'queryKey') return () => path;
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: String };
});

const { MeetingNotes, NotesPreviewPanel, draftAfterSave, editNotes, notesSaveInput, parseNoteTimestamps, withinNotesLimit } = await import('../src/components/meeting-notes.tsx');

function wrap(node: React.ReactNode) {
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale="en" messages={catalog('en')}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}
const box = (body: string, enabled: boolean) => {
  client.current.setQueryData(['meetings', 'results', 'notesGet'], { meetingId: 'm1', body, updatedAt: body ? '2026-11-14T10:00:00.000Z' : null });
  client.current.setQueryData(['meetings', 'results', 'summaryStatus'], { meetingId: 'm1', enabled, reason: enabled ? null : 'off' });
  return wrap(<MeetingNotes meetingId="m1" />);
};
// The text of a piece of markup, by a scan (no pattern is used to strip tags): everything outside a tag.
const textOf = (html: string): string => {
  let out = '';
  let inTag = false;
  for (const ch of html) {
    if (ch === '<') inTag = true;
    else if (ch === '>') inTag = false;
    else if (!inTag) out += ch;
  }
  return out;
};
const buttons = (html: string) => [...html.matchAll(/<button([^>]*)>((?:(?!<\/button>).)*)<\/button>/g)].map((m) => ({ attrs: m[1] ?? '', text: textOf(m[2] ?? '') }));

describe('MeetingNotes', () => {
  it('shows the recorder their saved notes and a private note, and saves with no AI at all', () => {
    const html = box('báo giá khách A\nNam gửi trước thứ sáu', false);
    expect(html).toContain('data-testid="meeting-notes"');
    expect(html).toContain('báo giá khách A');
    expect(html).toContain(en.meetings.notes.private);
    const save = buttons(html).find((b) => b.text === en.meetings.notes.save);
    expect(save).toBeDefined();
    // Nothing typed since the last save: nothing to save yet.
    expect(save?.attrs).toMatch(/\sdisabled(=|\s|>|$)/);
    // AI off: the box works and no "write it out" button is offered.
    expect(html).not.toContain(en.meetings.notes.enhance);
  });

  it('offers "Write it out in full" only when Vy may summarize here, and only with saved notes', () => {
    const on = box('một dòng', true);
    const ask = buttons(on).find((b) => b.text === en.meetings.notes.enhance);
    expect(ask).toBeDefined();
    expect(ask?.attrs).not.toMatch(/\sdisabled(=|\s|>|$)/);
    expect(on).toContain(en.meetings.notes.enhanceHint);
    const empty = box('', true);
    expect(buttons(empty).find((b) => b.text === en.meetings.notes.enhance)?.attrs).toMatch(/\sdisabled(=|\s|>|$)/);
  });

  it('keeps 44px phone tap targets on save and Vy enhance buttons without adding any coworker chat UI (#10162)', () => {
    const html = box('saved line', true);
    const save = buttons(html).find((b) => b.text === en.meetings.notes.save);
    const enhance = buttons(html).find((b) => b.text === en.meetings.notes.enhance);
    expect(save?.attrs).toContain('max-md:min-h-11');
    expect(save?.attrs).toContain('data-testid="meeting-notes-save"');
    expect(enhance?.attrs).toContain('max-md:min-h-11');
    expect(enhance?.attrs).toContain('data-testid="meeting-notes-enhance"');
    expect(html).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty|Vy)/i);
  });
});

describe('the expansion', () => {
  const preview = (over: Partial<NotesPreview> = {}): NotesPreview => ({
    meetingId: 'm1',
    runId: 'r1',
    template: 'briefing',
    dropped: 2,
    enhanced: {
      sections: [
        { key: 'progress', lines: [{ own: true, text: 'báo giá khách A', seconds: null }, { own: false, text: 'Khách A hẹn gặp lúc 9 giờ.', seconds: 125 }] },
        { key: 'plan', lines: [{ own: true, text: 'Nam gửi trước thứ sáu', seconds: null }] },
      ],
    },
    ...over,
  });
  const render = (p: NotesPreview, copy: MinutesTemplateCopy | null = null) => {
    client.current.setQueryData(['meetings', 'results', 'enhancePreview'], p);
    return wrap(<NotesPreviewPanel meetingId="m1" runId="r1" onCopied={() => undefined} minutesTemplate={copy} />);
  };

  it('tells the recorder\'s own lines from the lines Vy added, and gives each added line the time of its transcript line', () => {
    const html = render(preview());
    const own = [...html.matchAll(/<li[^>]*data-own="true"[^>]*>(.*?)<\/li>/g)].map((m) => textOf(m[1] ?? ''));
    const added = [...html.matchAll(/<li[^>]*data-own="false"[^>]*>(.*?)<\/li>/g)].map((m) => textOf(m[1] ?? ''));
    expect(own).toEqual(['báo giá khách A', 'Nam gửi trước thứ sáu']);
    expect(added).toHaveLength(1);
    expect(added[0]).toContain(en.meetings.notes.added);
    expect(added[0]).toContain('Khách A hẹn gặp lúc 9 giờ.');
    // 125 seconds is 2:05 in the transcript.
    expect(added[0]).toContain('2:05');
    // Only the lines Vy added carry the badge.
    expect(own.join(' ')).not.toContain(en.meetings.notes.added);
  });

  it('groups the lines under the template\'s section names, says how many of Vy\'s lines were dropped, and asks for the recorder\'s click to copy', () => {
    const html = render(preview());
    expect(html).toContain(en.meetings.templates.sections.briefing.progress);
    expect(html).toContain(en.meetings.templates.sections.briefing.plan);
    expect(html).toContain('2 of Vy');
    expect(html).toContain(en.meetings.results.vy.copy);
    expect(html).toContain(en.meetings.notes.copyReplaces);
    const copyBtn = buttons(html).find((b) => b.text === en.meetings.results.vy.copy);
    expect(copyBtn?.attrs).toContain('max-md:min-h-11');
    expect(copyBtn?.attrs).toContain('data-testid="notes-preview-copy-summary"');
  });

  // A run on an organization's template (#3578) names its sections s1, s2, ...: the headings are the titles of the meeting's copy, shown as the text they are.
  it('heads a custom template\'s sections with the copy\'s titles as escaped text, never a message key', () => {
    const copy: MinutesTemplateCopy = {
      name: 'Mẫu',
      hash: 'a'.repeat(32),
      sections: [
        { key: 's1', title: '<img src=x onerror=alert(1)>', hint: '' },
        { key: 's2', title: '**bold** thật', hint: '' },
      ],
    };
    const html = render(
      preview({ template: 'custom', enhanced: { sections: [{ key: 's1', lines: [{ own: true, text: 'một', seconds: null }] }, { key: 's2', lines: [{ own: true, text: 'hai', seconds: null }] }] } }),
      copy,
    );
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('**bold** thật');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('templates.sections.custom');
  });

  it('shows the general summary\'s one block with no heading, and no dropped note when nothing was dropped', () => {
    const html = render(preview({ template: 'general', dropped: 0, enhanced: { sections: [{ key: null, lines: [{ own: true, text: 'một dòng', seconds: null }, { own: false, text: 'Thêm một dòng.', seconds: 5 }] }] } }));
    expect(html).not.toContain('<h4');
    expect(html).not.toContain('were dropped');
    expect(html.match(/data-own=/g)).toHaveLength(2);
  });
});

describe('saving the notes (#5786)', () => {
  it('sends the text trimmed with the updatedAt the notes were loaded from, null when there were none, so a note that changed since is refused and not overwritten', () => {
    expect(notesSaveInput('m1', '  báo giá khách A \n', '2026-12-02T03:00:00.123Z')).toEqual({ meetingId: 'm1', body: 'báo giá khách A', basedOn: '2026-12-02T03:00:00.123Z' });
    expect(notesSaveInput('m1', 'dòng đầu', null)).toEqual({ meetingId: 'm1', body: 'dòng đầu', basedOn: null });
  });

  it('keeps the stamp a draft started from while the notes are refetched under it, so the save of the older text is refused and not passed (#5786)', () => {
    const first = editNotes(null, 'a', '2026-12-02T03:00:00.000Z');
    // A carried line landed meanwhile: the cache now holds a newer stamp, and the next keystroke must not take it.
    const next = editNotes(first, 'ab', '2026-12-02T03:05:00.000Z');
    expect(next).toEqual({ text: 'ab', basedOn: '2026-12-02T03:00:00.000Z' });
    expect(editNotes(null, 'x', null)).toEqual({ text: 'x', basedOn: null });
  });

  it('lets go of the draft after a save only when nothing was typed meanwhile, else keeps the newer text based on the stamp the save returned', () => {
    const at = '2026-12-02T03:10:00.000Z';
    expect(draftAfterSave({ text: 'abc', basedOn: null }, 'abc', at)).toBeNull();
    expect(draftAfterSave({ text: 'abcd', basedOn: null }, 'abc', at)).toEqual({ text: 'abcd', basedOn: at });
    expect(draftAfterSave(null, 'abc', at)).toBeNull();
  });

  it('counts the box limit in code points: 6000 emoji fit, 6001 do not', () => {
    expect(withinNotesLimit('😀'.repeat(6000))).toBe(true);
    expect(withinNotesLimit('😀'.repeat(6001))).toBe(false);
    expect(withinNotesLimit('a'.repeat(6000))).toBe(true);
    expect(withinNotesLimit('a'.repeat(6001))).toBe(false);
  });

  it('has words in both languages for the refusal and the button that loads the latest notes', async () => {
    const { vi } = await import('../src/i18n/messages/vi.ts');
    expect(en.kernelErrors.codes.NOTES_STALE).toBeTruthy();
    expect(vi.kernelErrors.codes.NOTES_STALE).toBeTruthy();
    expect(en.meetings.notes.reloadLatest).toBeTruthy();
    expect(vi.meetings.notes.reloadLatest).toBeTruthy();
  });
});

describe('note timestamp links (#6547)', () => {
  it('parses [mm:ss] and [hh:mm:ss] tokens into seconds while leaving invalid tokens and HTML payloads as plain text', () => {
    expect(parseNoteTimestamps('')).toEqual([]);
    expect(parseNoteTimestamps('Không có mốc')).toEqual([{ kind: 'text', text: 'Không có mốc' }]);
    expect(parseNoteTimestamps('Khách chốt [01:05] và [1:02:05] cuối buổi')).toEqual([
      { kind: 'text', text: 'Khách chốt ' },
      { kind: 'timestamp', label: '[01:05]', seconds: 65 },
      { kind: 'text', text: ' và ' },
      { kind: 'timestamp', label: '[1:02:05]', seconds: 3725 },
      { kind: 'text', text: ' cuối buổi' },
    ]);
    expect(parseNoteTimestamps('[99:99] [abc] <script>alert(1)</script> [00:00]')).toEqual([
      { kind: 'text', text: '[99:99] [abc] <script>alert(1)</script> ' },
      { kind: 'timestamp', label: '[00:00]', seconds: 0 },
    ]);
  });

  it('renders accessible 44px seek buttons when onSeek is passed, and escapes any HTML safely', () => {
    client.current.setQueryData(['meetings', 'results', 'notesGet'], {
      meetingId: 'm1',
      body: '<img src=x onerror=alert(1)> [01:05] chốt báo giá',
      updatedAt: '2026-12-05T02:00:00.000Z',
    });
    client.current.setQueryData(['meetings', 'results', 'summaryStatus'], { meetingId: 'm1', enabled: false, reason: 'off' });

    const withSeek = wrap(<MeetingNotes meetingId="m1" onSeek={() => undefined} />);
    expect(withSeek).toContain('data-testid="meeting-notes-timestamps"');
    expect(withSeek).toContain('data-testid="notes-timestamp-seek"');
    expect(withSeek).toContain('max-md:min-h-11');
    expect(withSeek).toContain('font-mono');
    expect(withSeek).toContain('underline');
    expect(withSeek).toContain(`aria-label="${en.meetings.notes.seekTo.replace('{time}', '[01:05]')}"`);
    expect(withSeek).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(withSeek).not.toContain('<img');

    const withoutSeek = wrap(<MeetingNotes meetingId="m1" />);
    expect(withoutSeek).not.toContain('data-testid="meeting-notes-timestamps"');
    expect(withoutSeek).not.toContain('data-testid="notes-timestamp-seek"');
  });
});
