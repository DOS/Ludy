// SPDX-License-Identifier: AGPL-3.0-only
// The transcript panel on a meeting's page (#2578, M4a): the recorder sees a draft with times, speakers and a way to correct
// each line; another reader sees only what was published, with no edit control; nobody else sees an empty box. Rendered on the
// server from the query cache, with no network.
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TRANSCRIPT_SEGMENTS_MAX, type Transcript } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const client = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
  correctCalls: [] as unknown[],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'call') {
          return async (input?: unknown) => {
            if (path.join('.') === 'meetings.transcript.correct') {
              client.correctCalls.push(input);
              return {};
            }
            return {};
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: String };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingTranscript, TranscriptLine, clock } = await import('../src/components/meeting-transcript.tsx');

const segment = (id: string, startSeconds: number, text: string, over: Partial<Transcript['segments'][number]> = {}) => ({
  id,
  startSeconds,
  endSeconds: startSeconds + 5,
  speakerLabel: 'Lan',
  text,
  stage: 'draft' as const,
  corrected: false,
  source: 'ludy' as const,
  ...over,
});

function render(transcript: Transcript, locale: 'en' | 'vi' = 'en', platformCut = false, onSeek?: (second: number) => void) {
  client.current.setQueryData(['meetings', 'transcript', 'get'], transcript);
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <MeetingTranscript meetingId="m1" platformCut={platformCut} {...(onSeek ? { onSeek } : {})} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('clock', () => {
  it('writes seconds as m:ss under an hour and h:mm:ss from an hour', () => {
    expect(clock(0)).toBe('0:00');
    expect(clock(65.9)).toBe('1:05');
    expect(clock(3599)).toBe('59:59');
    expect(clock(3725.4)).toBe('1:02:05');
    expect(clock(-3)).toBe('0:00');
  });
});

describe('MeetingTranscript', () => {
  const draft: Transcript = {
    meetingId: 'm1',
    isRecorder: true,
    stage: 'draft',
    segments: [segment('a', 0, 'Xin chào mọi người'), segment('b', 3725, 'Hẹn gặp lại', { speakerLabel: 'Anh Nam', corrected: true })],
  };

  it('shows the recorder the draft with times, speakers, the private note and a correct button per line', () => {
    const html = render(draft);
    expect(html).toContain(en.meetings.transcript.draftTitle);
    expect(html).toContain('Only you see this draft');
    expect(html).toContain('Xin chào mọi người');
    expect(html).toContain('0:00');
    expect(html).toContain('1:02:05');
    expect(html).toContain('Anh Nam');
    expect(html.match(/data-testid="transcript-line"/g)).toHaveLength(2);
    expect(html).toContain('Correct the line at 0:00');
    expect(html).toContain(en.meetings.transcript.corrected);
  });

  it('shows another reader published lines only, with no edit control and no draft wording', () => {
    const html = render({ meetingId: 'm1', isRecorder: false, stage: 'published', segments: [segment('c', 10, 'Đã công bố', { stage: 'published' })] });
    expect(html).toContain('Đã công bố');
    expect(html).toContain(en.meetings.transcript.title);
    expect(html).not.toContain(en.meetings.transcript.draftTitle);
    expect(html).not.toContain('Correct the line');
  });

  it('says in words, with the platform\'s name, that imported lines are the platform\'s and not Ludy\'s, and when there are as many as a draft holds that the rest may be missing (C2, #3174; #3922)', () => {
    for (const locale of ['en', 'vi'] as const) {
      const messages = locale === 'en' ? en : viMessages;
      const from = (n: number, source: 'ludy' | 'google_meet') => Array.from({ length: n }, (_, i) => segment(`s${i}`, i, `dòng ${i}`, { source }));
      const some = render({ meetingId: 'm1', isRecorder: true, stage: 'draft', segments: from(3, 'google_meet') }, locale);
      expect(some, locale).toContain(messages.meetings.transcript.platformSource.replace('{platform}', 'Google Meet'));
      expect(some, locale).not.toContain('data-testid="transcript-cut"');
      const full = render({ meetingId: 'm1', isRecorder: true, stage: 'draft', segments: from(TRANSCRIPT_SEGMENTS_MAX, 'google_meet') }, locale);
      expect(full, locale).toContain('data-testid="transcript-cut"');
      expect(full, locale).toContain('data-testid="transcript-platform"');
      // Ludy's own transcription carries neither line, however long.
      const own = render({ meetingId: 'm1', isRecorder: true, stage: 'draft', segments: from(TRANSCRIPT_SEGMENTS_MAX, 'ludy') }, locale);
      expect(own, locale).not.toContain('data-testid="transcript-platform"');
      expect(own, locale).not.toContain('data-testid="transcript-cut"');
    }
  });

  it('says in words that the platform\'s transcript was cut when the meeting says so, to any reader and with fewer lines than a draft holds (#3922)', () => {
    for (const locale of ['en', 'vi'] as const) {
      const messages = locale === 'en' ? en : viMessages;
      const from = (n: number, source: 'ludy' | 'google_meet') => Array.from({ length: n }, (_, i) => segment(`s${i}`, i, `dòng ${i}`, { source }));
      const known = messages.meetings.transcript.platformCutKnown.replace('{platform}', 'Google Meet');
      for (const isRecorder of [true, false]) {
        const cut = render({ meetingId: 'm1', isRecorder, stage: isRecorder ? 'draft' : 'published', segments: from(3, 'google_meet') }, locale, true);
        expect(cut, `${locale} ${isRecorder}`).toContain('data-testid="transcript-cut"');
        expect(cut, `${locale} ${isRecorder}`).toContain(known);
      }
      // At the limit with the flag, the exact line replaces the guess, never both.
      const both = render({ meetingId: 'm1', isRecorder: true, stage: 'draft', segments: from(TRANSCRIPT_SEGMENTS_MAX, 'google_meet') }, locale, true);
      expect(both, locale).toContain(known);
      expect(both.match(/data-testid="transcript-cut"/g)?.length, locale).toBe(1);
      // No flag and fewer lines than the limit: nothing. The flag on Ludy's own lines: nothing either.
      expect(render({ meetingId: 'm1', isRecorder: true, stage: 'draft', segments: from(3, 'google_meet') }, locale), locale).not.toContain('data-testid="transcript-cut"');
      expect(render({ meetingId: 'm1', isRecorder: true, stage: 'draft', segments: from(3, 'ludy') }, locale, true), locale).not.toContain('data-testid="transcript-cut"');
    }
  });

  it('says nothing to a reader when no transcript is shared, and tells the recorder the meeting works without one', () => {
    expect(render({ meetingId: 'm1', isRecorder: false, stage: 'none', segments: [] })).toBe('');
    const html = render({ meetingId: 'm1', isRecorder: true, stage: 'none', segments: [] });
    expect(html).toContain('No transcript yet');
    expect(html).toContain('work without one');
  });

  it('is worded in Vietnamese too', () => {
    const html = render(draft, 'vi');
    expect(html).toContain(viMessages.meetings.transcript.draftTitle);
    expect(html).toContain('Chỉ bạn thấy bản nháp này');
  });
});

describe('the filters above the lines (#4954)', () => {
  const lines: Transcript = {
    meetingId: 'm1',
    isRecorder: false,
    stage: 'published',
    segments: [
      segment('q', 0, 'Gói này giá bao nhiêu?', { stage: 'published' }),
      segment('f', 5, 'Báo giá 2.500.000đ một tháng', { stage: 'published' }),
      segment('d', 9, 'Em gửi hợp đồng vào thứ Sáu', { stage: 'published' }),
      segment('x', 12, 'Cảm ơn anh', { stage: 'published' }),
    ],
  };

  it('offers the three filters with how many lines each finds, and shows every line until one is picked', () => {
    const html = render(lines);
    expect(html).toContain('data-testid="transcript-filters"');
    expect(html).toContain('Questions (1)');
    expect(html).toContain('Figures (1)');
    expect(html).toContain('Dates and deadlines (1)');
    expect(html.match(/aria-pressed="false"[^>]*data-testid="transcript-filter-/g)).toHaveLength(3);
    expect(html.match(/data-testid="transcript-line"/g)).toHaveLength(4);
    // The status note is always in the page (so a screen reader announces its text) and empty until a filter is picked.
    expect(html).toContain('data-testid="transcript-filter-note"></p>');
  });

  it('is worded in Vietnamese', () => {
    const html = render(lines, 'vi');
    expect(html).toContain('Câu hỏi (1)');
    expect(html).toContain('Con số (1)');
    expect(html).toContain('Hạn và ngày (1)');
  });

  it('is not shown when the reader has no lines to read', () => {
    expect(render({ meetingId: 'm1', isRecorder: false, stage: 'none', segments: [] })).not.toContain('transcript-filters');
  });

  it('names nothing of a line the reader may not read: the counts come from the lines in the transcript the kernel returned', () => {
    // The recorder's draft lines are the recorder's alone: another reader's transcript holds published lines only, so the counts are theirs.
    const html = render({ ...lines, segments: [lines.segments[3] as (typeof lines.segments)[number]] });
    expect(html).toContain('Questions (0)');
    expect(html).toContain('Figures (0)');
  });
});

describe('the time of a line (#4816)', () => {
  const transcript = (): Transcript => ({ meetingId: 'm1', isRecorder: false, stage: 'published', segments: [segment('s1', 65.4, 'Chào mọi người', { stage: 'published' }), segment('s2', 3725, 'Hẹn gặp lại', { stage: 'published' })] });

  it('is a button that moves the recording to the start of the line when a recording is loaded, worded for the time', () => {
    const html = render(transcript(), 'en', false, () => undefined);
    expect(html.match(/data-testid="transcript-seek"/g)).toHaveLength(2);
    expect(html).toContain(`aria-label="${en.meetings.transcript.seekTo.replace('{time}', '1:05')}"`);
    expect(html).toContain(`aria-label="${en.meetings.transcript.seekTo.replace('{time}', '1:02:05')}"`);
    expect(render(transcript(), 'vi', false, () => undefined)).toContain(`aria-label="${viMessages.meetings.transcript.seekTo.replace('{time}', '1:05')}"`);
  });

  it('is plain text when no recording is loaded', () => {
    const html = render(transcript());
    expect(html).not.toContain('data-testid="transcript-seek"');
    expect(html).toContain('1:05');
  });
});

describe('the recorder\'s transcription card (#3033)', () => {
  const none: Transcript = { meetingId: 'm1', isRecorder: true, stage: 'none', segments: [] };
  const withStatus = (status: { state: string; runId: string | null; errorCode: string | null }, locale: 'en' | 'vi' = 'en') => {
    client.current.setQueryData(['meetings', 'transcript', 'status'], { meetingId: 'm1', enabled: true, ...status });
    try {
      return render(none, locale);
    } finally {
      client.current.removeQueries({ queryKey: ['meetings', 'transcript', 'status'] });
    }
  };

  it('offers a way to stop a run that is going, with its hint, in both languages, and no start button meanwhile', () => {
    const html = withStatus({ state: 'running', runId: 'r1', errorCode: null });
    expect(html).toContain(en.meetings.transcript.vy.running);
    expect(html).toContain(en.meetings.transcript.vy.stop);
    expect(html).toContain(en.meetings.transcript.vy.stopHint);
    expect(html).not.toContain(en.meetings.transcript.vy.start);
    const vn = withStatus({ state: 'running', runId: 'r1', errorCode: null }, 'vi');
    expect(vn).toContain(viMessages.meetings.transcript.vy.stop);
    expect(vn).toContain(viMessages.meetings.transcript.vy.stopHint);
  });

  it('shows no stop button when nothing is running, and says in words that the recorder stopped a run', () => {
    expect(withStatus({ state: 'none', runId: null, errorCode: null })).not.toContain(en.meetings.transcript.vy.stop);
    expect(withStatus({ state: 'ready', runId: 'r1', errorCode: null })).not.toContain(en.meetings.transcript.vy.stop);
    const stopped = withStatus({ state: 'failed', runId: 'r1', errorCode: 'RUN_CANCELLED' });
    expect(stopped).toContain(en.meetings.transcript.vy.codes.RUN_CANCELLED);
    expect(stopped).not.toContain(en.meetings.transcript.vy.stopHint);
    expect(withStatus({ state: 'failed', runId: 'r1', errorCode: 'RUN_CANCELLED' }, 'vi')).toContain(viMessages.meetings.transcript.vy.codes.RUN_CANCELLED);
  });
});

describe('MeetingTranscript row memoization and hoisted edit mutation (#6546)', () => {
  const domHarness = createScopedDomHarness(() => {
    client.correctCalls.length = 0;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('wraps row Line in React.memo', () => {
    expect((TranscriptLine as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for('react.memo'));
  });

  it('saves a line correction through the hoisted mutation without per-row hooks', async () => {
    client.current.clear();
    client.correctCalls.length = 0;
    client.current.setQueryData(['meetings', 'transcript', 'get'], {
      meetingId: 'm1',
      isRecorder: true,
      stage: 'draft',
      segments: [
        segment('s1', 0, 'Xin chào Crôp'),
        segment('s2', 12, 'Hẹn gặp lại'),
      ],
    });
    client.current.setQueryData(['meetings', 'transcript', 'status'], { meetingId: 'm1', enabled: false, state: 'none', runId: null, errorCode: null });
    client.current.setQueryData(['meetings', 'highlight', 'list'], { highlights: [] });
    client.current.setQueryData(['meetings', 'translation', 'transcriptStatus'], { enabled: false, state: 'none', to: 'en', done: 0, total: 0, remaining: 0, errorCode: null });
    client.current.setQueryData(['meetings', 'translation', 'transcriptGet'], { meetingId: 'm1', to: 'en', parts: [] });

    const body = domHarness.installScopedDom();
    (globalThis as unknown as { location: { pathname: string; search: string } }).location = { pathname: '/o/acme/meetings/m1', search: '' };
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client.current}>
          <IntlProvider locale="en" messages={catalog('en')}>
            <MeetingTranscript meetingId="m1" />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const editBtn = container.querySelector(`button[aria-label="${en.meetings.transcript.editLine.replace('{time}', '0:00')}"]`);
    expect(editBtn).not.toBeNull();
    await act(async () => {
      editBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    const textarea = container.querySelector(`textarea[aria-label="${en.meetings.transcript.text}"]`);
    expect(textarea).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(textarea, 'Xin chào Ludy');
      textarea?.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
    });

    const saveBtn = container.querySelectorAll('button').find((b) => b.textContent === en.meetings.transcript.save);
    expect(saveBtn).toBeDefined();
    await act(async () => {
      saveBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(client.correctCalls).toEqual([{ segmentId: 's1', text: 'Xin chào Ludy' }]);
  });
});
