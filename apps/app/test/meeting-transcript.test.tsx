// SPDX-License-Identifier: AGPL-3.0-only
// The transcript panel on a meeting's page (#2578, M4a): the recorder sees a draft with times, speakers and a way to correct
// each line; another reader sees only what was published, with no edit control; nobody else sees an empty box. Rendered on the
// server from the query cache, with no network.
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider, useTranslations } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SpeakerGuessAnswer, Transcript, TranscriptTranslationStatus } from '@ludy/kernel-contract';
import { TRANSCRIPT_SEGMENTS_MAX } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const client = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
  correctCalls: [] as unknown[],
  nameSpeakerCalls: [] as unknown[],
  mergeLinesCalls: [] as unknown[],
  speakerGuessCalls: [] as unknown[],
  speakerGuessResponse: { state: 'none', errorCode: null, guesses: [], dropped: 0 } as SpeakerGuessAnswer,
  correctHandler: null as ((input: unknown) => Promise<unknown>) | null,
  nameSpeakerHandler: null as ((input: unknown) => Promise<unknown>) | null,
  mergeLinesHandler: null as ((input: unknown) => Promise<unknown>) | null,
  speakerGuessHandler: null as ((input: unknown) => Promise<unknown>) | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: { meetingId?: string; to?: string } }) => {
            const meetingId = opts?.input?.meetingId;
            const to = opts?.input?.to;
            const scopedKey = meetingId
              ? to !== undefined
                ? [...path, meetingId, to]
                : [...path, meetingId]
              : path;
            const meetingKey = meetingId ? [...path, meetingId] : path;
            const key =
              client.current.getQueryData(scopedKey) !== undefined
                ? scopedKey
                : client.current.getQueryData(meetingKey) !== undefined
                  ? meetingKey
                  : path;
            return {
              queryKey: key,
              queryFn: () => {
                const cached =
                  client.current.getQueryData(scopedKey) ??
                  client.current.getQueryData(meetingKey) ??
                  client.current.getQueryData(path);
                return cached !== undefined ? Promise.resolve(cached) : Promise.reject(new Error('not fetched'));
              },
            };
          };
        }
        if (prop === 'call') {
          return async (input?: unknown) => {
            const key = path.join('.');
            if (key === 'meetings.transcript.correct') {
              client.correctCalls.push(input);
              if (client.correctHandler) return client.correctHandler(input);
              return {};
            }
            if (key === 'meetings.results.nameSpeaker') {
              client.nameSpeakerCalls.push(input);
              if (client.nameSpeakerHandler) return client.nameSpeakerHandler(input);
              const payload = input as { meetingId?: string; label: string; name: string };
              return { meetingId: payload.meetingId ?? 'm1', label: payload.label, name: payload.name, lines: 1 };
            }
            if (key === 'meetings.transcript.mergeLines') {
              client.mergeLinesCalls.push(input);
              if (client.mergeLinesHandler) return client.mergeLinesHandler(input);
              const payload = input as { meetingId?: string };
              return { meetingId: payload.meetingId ?? 'm1', mergedSegmentId: 'merged-1', removedSegmentIds: ['s1', 's2'], startSeconds: 0, endSeconds: 15, speakerLabel: 'Lan', text: 'Merged' };
            }
            if (key === 'meetings.results.speakerGuess') {
              client.speakerGuessCalls.push(input);
              if (client.speakerGuessHandler) return client.speakerGuessHandler(input);
              return client.speakerGuessResponse;
            }
            return {};
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: String, extractMeetingTranscriptDocx: vi.fn() };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingTranscript, SpeakerMergeBar, TranscriptLine, clock } = await import('../src/components/meeting-transcript.tsx');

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

  // It renders 5000 lines four times (en and vi, platform lines and Ludy's own): 2 to 5 seconds on CI, so the default 5 second timeout fails under load (#7711).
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
  }, 30_000);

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
    // The recorder of a meeting with no line is offered the file they may already have (#7678), in words, with the file input; no reader and no meeting with lines is.
    expect(html).toContain('data-testid="transcript-attach"');
    expect(html).toContain('Add a transcript file');
    expect(html).toContain('Choose a transcript file (.vtt, .srt, .txt, .docx, .pdf)');
    expect(html).toContain(
      'accept=".vtt,.srt,.txt,.docx,.pdf,text/vtt,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/pdf"',
    );
    expect(html).toContain('Add to this meeting');
    expect(render({ meetingId: 'm1', isRecorder: false, stage: 'none', segments: [] })).not.toContain('transcript-attach');
    expect(render(draft)).not.toContain('transcript-attach');
    const vi = render({ meetingId: 'm1', isRecorder: true, stage: 'none', segments: [] }, 'vi');
    expect(vi).toContain('Thêm tệp chép lời');
    expect(vi).toContain('Chọn tệp chép lời (.vtt, .srt, .txt, .docx, .pdf)');
    expect(vi).toContain('Thêm vào cuộc họp này');
    expect(vi).not.toMatch(/[–—]/);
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
    client.current.setQueryData(['meetings', 'transcript', 'redactCandidates'], { candidates: [], truncated: false });
    client.current.setQueryData(['meetings', 'highlight', 'list'], { highlights: [] });
    client.current.setQueryData(['meetings', 'translation', 'transcriptStatus'], { enabled: false, state: 'none', to: 'en', done: 0, total: 0, remaining: 0, errorCode: null });
    client.current.setQueryData(['meetings', 'translation', 'transcriptGet'], { meetingId: 'm1', to: 'en', parts: [] });

    const body = domHarness.installScopedDom();
    (globalThis as unknown as { location: { pathname: string; search: string } }).location = { pathname: '/acme/meetings/m1', search: '' };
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

describe('SpeakerMergeBar and adjacent line merge UI (#6565 Slice 1)', () => {
  const domHarness = createScopedDomHarness(() => {
    client.correctCalls.length = 0;
    client.nameSpeakerCalls.length = 0;
    client.mergeLinesCalls.length = 0;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('renders SpeakerMergeBar and Merge with above on draft transcripts only, with mobile touch targets', () => {
    client.current.setQueryData(['meetings', 'get'], {
      id: 'm1',
      recorderUserId: 'u1',
      readers: ['u2'],
    });
    client.current.setQueryData(['org', 'get'], {
      members: [
        { userId: 'u1', displayName: 'Hoàng Văn Ghi', email: 'ghi@example.com' },
        { userId: 'u2', displayName: 'Trần Thị Lan', email: 'lan@example.com' },
      ],
    });
    client.current.setQueryData(['meetings', 'links', 'list'], [
      { id: 'l1', meetingId: 'm1', kind: 'party', targetId: 'p1', label: 'Chị Hương (Khách)', createdBy: 'u1', createdAt: '2026-12-01T00:00:00Z' },
    ]);

    const draft: Transcript = {
      meetingId: 'm1',
      isRecorder: true,
      stage: 'draft',
      segments: [
        segment('s1', 0, 'Xin chào', { speakerLabel: 'Người nói 1' }),
        segment('s2', 5, 'mọi người', { speakerLabel: 'Người nói 1' }),
        segment('s3', 10, 'bên em gửi báo giá', { speakerLabel: 'Người nói 2' }),
      ],
    };

    const htmlVi = render(draft, 'vi');
    expect(htmlVi).toContain('data-testid="speaker-merge-bar"');
    expect(htmlVi.replace(/&amp;/g, '&')).toContain(viMessages.meetings.transcript.speakers.title);
    expect(htmlVi).toContain('Chị Hương (Khách)');
    expect(htmlVi).toContain('Trần Thị Lan');
    expect(htmlVi.match(/data-testid="transcript-merge-up"/g)).toHaveLength(2);
    expect(htmlVi).toContain(viMessages.meetings.transcript.mergeUp);
    expect(htmlVi).toContain('max-md:min-h-11');

    const htmlEn = render(draft, 'en');
    expect(htmlEn.replace(/&amp;/g, '&')).toContain(en.meetings.transcript.speakers.title);
    expect(htmlEn).toContain(en.meetings.transcript.mergeUp);

    // Non-recorder / published transcripts must not render speaker rename or merge controls.
    const publishedReader = render({
      meetingId: 'm1',
      isRecorder: false,
      stage: 'published',
      segments: [
        segment('p1', 0, 'Dòng một', { stage: 'published' }),
        segment('p2', 5, 'Dòng hai', { stage: 'published' }),
      ],
    }, 'vi');
    expect(publishedReader).not.toContain('data-testid="speaker-merge-bar"');
    expect(publishedReader).not.toContain('data-testid="transcript-merge-up"');
  });

  it('supports 1-click contact/guest rename, confirmMerge prompt, and 1-click or confirmed merge up', async () => {
    client.current.clear();
    client.nameSpeakerCalls.length = 0;
    client.mergeLinesCalls.length = 0;
    client.current.setQueryData(['meetings', 'transcript', 'get'], {
      meetingId: 'm1',
      isRecorder: true,
      stage: 'draft',
      segments: [
        segment('s1', 0, 'Chào anh,', { speakerLabel: 'Anh Minh' }),
        segment('s2', 4, 'em gửi báo giá.', { speakerLabel: 'Anh Minh' }),
        segment('s3', 10, 'Cảm ơn Minh.', { speakerLabel: 'Người nói 2' }),
      ],
    });
    client.current.setQueryData(['meetings', 'get'], { id: 'm1', recorderUserId: 'u1', readers: [] });
    client.current.setQueryData(['org', 'get'], { members: [{ userId: 'u1', displayName: 'Anh Minh', email: 'minh@example.com' }] });
    client.current.setQueryData(['meetings', 'links', 'list'], [
      { id: 'l1', meetingId: 'm1', kind: 'party', targetId: 'p1', label: 'Chị Hương', createdBy: 'u1', createdAt: '2026-12-01T00:00:00Z' },
    ]);
    client.current.setQueryData(['meetings', 'transcript', 'status'], { meetingId: 'm1', enabled: false, state: 'none', runId: null, errorCode: null });
    client.current.setQueryData(['meetings', 'transcript', 'redactCandidates'], { candidates: [], truncated: false });
    client.current.setQueryData(['meetings', 'highlight', 'list'], { highlights: [] });
    client.current.setQueryData(['meetings', 'translation', 'transcriptStatus'], { enabled: false, state: 'none', to: 'en', done: 0, total: 0, remaining: 0, errorCode: null });
    client.current.setQueryData(['meetings', 'translation', 'transcriptGet'], { meetingId: 'm1', to: 'en', parts: [] });

    const body = domHarness.installScopedDom();
    (globalThis as unknown as { location: { pathname: string; search: string } }).location = { pathname: '/acme/meetings/m1', search: '' };
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client.current}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <MeetingTranscript meetingId="m1" />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // Default selected speaker is Người nói 2. Clicking an existing speaker label (Anh Minh) opens merge confirmation first without calling RPC.
    const attendeePick = container.querySelector('[data-testid="speaker-pick-attendee"]');
    expect(attendeePick).not.toBeNull();
    await act(async () => {
      attendeePick?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(client.nameSpeakerCalls).toEqual([]);
    const confirmYes = container.querySelector('[data-testid="speaker-merge-confirm-yes"]');
    expect(confirmYes).not.toBeNull();
    await act(async () => {
      confirmYes?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(client.nameSpeakerCalls).toEqual([{ meetingId: 'm1', label: 'Người nói 2', name: 'Anh Minh', confirmMerge: true }]);

    // Clicking linked CRM contact renames immediately in 1 click.
    const contactPick = container.querySelector('[data-testid="speaker-pick-contact"]');
    expect(contactPick).not.toBeNull();
    await act(async () => {
      contactPick?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(client.nameSpeakerCalls).toHaveLength(2);
    expect(client.nameSpeakerCalls[1]).toEqual({ meetingId: 'm1', label: 'Người nói 2', name: 'Chị Hương' });

    // Typing a custom guest name and submitting renames immediately without confirmMerge.
    const guestInput = container.querySelector(`input[placeholder="${viMessages.meetings.transcript.speakers.guestPlaceholder}"]`);
    expect(guestInput).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
    await act(async () => {
      if (guestInput && guestInput.type === '') guestInput.type = 'text';
      setter?.call(guestInput, 'Khách mời Tuấn');
      guestInput?.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
    });
    const form = guestInput?.closest('form');
    await act(async () => {
      form?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    expect(client.nameSpeakerCalls).toHaveLength(3);
    expect(client.nameSpeakerCalls[2]).toEqual({ meetingId: 'm1', label: 'Người nói 2', name: 'Khách mời Tuấn' });

    // Same-speaker merge up (s2 -> s1) runs in 1 click; different-speaker merge up (s3 -> s2) asks confirmation first.
    const mergeButtons = container.querySelectorAll('[data-testid="transcript-merge-up"]');
    expect(mergeButtons).toHaveLength(2);
    await act(async () => {
      mergeButtons[0]?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(client.mergeLinesCalls).toEqual([{ meetingId: 'm1', firstSegmentId: 's1', secondSegmentId: 's2' }]);

    await act(async () => {
      mergeButtons[1]?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(client.mergeLinesCalls).toHaveLength(1);
    const diffConfirm = container.querySelector('[data-testid="transcript-merge-up-confirm"]');
    expect(diffConfirm).not.toBeNull();
    const diffConfirmBtn = diffConfirm?.querySelector('button');
    await act(async () => {
      diffConfirmBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(client.mergeLinesCalls).toHaveLength(2);
    expect(client.mergeLinesCalls[1]).toEqual({
      meetingId: 'm1',
      firstSegmentId: 's2',
      secondSegmentId: 's3',
      confirmDifferentSpeaker: true,
    });
  });
});

describe('Vy speaker guessing UI (#6565 Slice 2)', () => {
  const domHarness = createScopedDomHarness(() => {
    client.correctCalls.length = 0;
    client.nameSpeakerCalls.length = 0;
    client.mergeLinesCalls.length = 0;
    client.speakerGuessCalls.length = 0;
    client.speakerGuessResponse = { state: 'none', errorCode: null, guesses: [], dropped: 0 };
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  function seedBaseQueries() {
    client.current.setQueryData(['meetings', 'transcript', 'get'], {
      meetingId: 'm1',
      stage: 'draft',
      isRecorder: true,
      segments: [
        segment('s1', 0, 'Xin chào cả nhà.', { speakerLabel: 'Anh Minh', stage: 'draft' }),
        segment('s2', 12, 'Em là Tuấn bên đối tác.', { speakerLabel: 'Người nói 2', stage: 'draft' }),
        segment('s3', 24, 'Tôi là Minh đây.', { speakerLabel: 'Speaker 3', stage: 'draft' }),
      ],
    });
    client.current.setQueryData(['meetings', 'get'], {
      id: 'm1',
      title: 'Họp thử Vy đoán người nói',
      recorderUserId: 'u-rec',
      readers: ['u-2'],
    });
    client.current.setQueryData(['org', 'get'], {
      members: [
        { userId: 'u-rec', displayName: 'Anh Minh' },
        { userId: 'u-2', displayName: 'Lan' },
      ],
    });
    client.current.setQueryData(['meetings', 'links', 'list'], []);
    client.current.setQueryData(['meetings', 'transcript', 'status'], { meetingId: 'm1', enabled: false, state: 'none', runId: null, errorCode: null });
    client.current.setQueryData(['meetings', 'transcript', 'redactCandidates'], { candidates: [], truncated: false });
    client.current.setQueryData(['meetings', 'highlight', 'list'], { highlights: [] });
    client.current.setQueryData(['meetings', 'translation', 'transcriptStatus'], { enabled: false, state: 'none', to: 'en', done: 0, total: 0, remaining: 0, errorCode: null });
    client.current.setQueryData(['meetings', 'translation', 'transcriptGet'], { meetingId: 'm1', to: 'en', parts: [] });
  }

  it('disables Vy đoán tên người nói with clear explanation when AI is off', async () => {
    seedBaseQueries();
    client.current.setQueryData(['meetings', 'results', 'speakerGuessStatus'], {
      meetingId: 'm1',
      available: false,
      reason: 'off',
      estimate: null,
    });

    const body = domHarness.installScopedDom();
    (globalThis as unknown as { location: { pathname: string; search: string } }).location = { pathname: '/acme/meetings/m1', search: '' };
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client.current}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <MeetingTranscript meetingId="m1" />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const trigger = container.querySelector('[data-testid="speaker-guess-trigger"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.hasAttribute('disabled')).toBe(true);
    expect(trigger?.textContent).toBe(viMessages.meetings.transcript.speakers.vy.ask);
    expect(container.querySelector('[data-testid="speaker-guess-blocked"]')?.textContent).toBe(viMessages.meetings.transcript.speakers.vy.off);
    expect(client.speakerGuessCalls).toEqual([]);
  });

  it('shows formatted cost, fetches Vy guesses on click, and applies via explicit approval with confirmMerge on collision', async () => {
    seedBaseQueries();
    client.current.setQueryData(['meetings', 'results', 'speakerGuessStatus'], {
      meetingId: 'm1',
      available: true,
      reason: null,
      estimate: { inputTokens: 800, outputTokens: 500, cost: '0.0012' },
    });
    client.speakerGuessResponse = {
      state: 'ready',
      errorCode: null,
      guesses: [
        {
          label: 'Người nói 2',
          suggestedName: 'Khách mời Tuấn',
          contactId: null,
          kind: 'guest',
          confidence: 'high',
          seconds: 12,
          reason: 'Người nói tự giới thiệu tên Tuấn.',
        },
        {
          label: 'Speaker 3',
          suggestedName: 'Anh Minh',
          contactId: null,
          kind: 'attendee',
          confidence: 'medium',
          seconds: 24,
          reason: 'Trùng khớp người tham dự Anh Minh.',
        },
      ],
      dropped: 0,
    };

    const body = domHarness.installScopedDom();
    (globalThis as unknown as { location: { pathname: string; search: string } }).location = { pathname: '/acme/meetings/m1', search: '' };
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client.current}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <MeetingTranscript meetingId="m1" />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const estimateText = container.querySelector('[data-testid="speaker-guess-estimate"]')?.textContent ?? '';
    expect(estimateText).toMatch(/1[.,]300/);
    expect(estimateText).toMatch(/0[.,]0012/);

    const trigger = container.querySelector('[data-testid="speaker-guess-trigger"]');
    expect(trigger?.className).toContain('max-md:min-h-11');
    await act(async () => {
      trigger?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(client.speakerGuessCalls).toEqual([{ meetingId: 'm1' }]);
    const cards = container.querySelectorAll('[data-testid="speaker-guess-card"]');
    expect(cards).toHaveLength(2);
    expect(client.nameSpeakerCalls).toEqual([]);

    const applyButtons = container.querySelectorAll('[data-testid="speaker-guess-apply"]');
    expect(applyButtons).toHaveLength(2);
    // WCAG 2.5.3: aria-label starts with visible text ("Áp dụng") and touch target >= 44px on mobile.
    expect(applyButtons[0]?.getAttribute('aria-label')?.startsWith(viMessages.meetings.transcript.speakers.vy.apply)).toBe(true);
    expect(applyButtons[0]?.className).toContain('max-md:min-h-11');

    // Applying guest guess without collision calls nameSpeaker once.
    await act(async () => {
      applyButtons[0]?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(client.nameSpeakerCalls).toEqual([{ meetingId: 'm1', label: 'Người nói 2', name: 'Khách mời Tuấn' }]);

    // Applying guess whose name collides with existing "Anh Minh" opens confirmMerge first, then calls with confirmMerge: true.
    const remainingApply = container.querySelector('[data-testid="speaker-guess-apply"]');
    await act(async () => {
      remainingApply?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(client.nameSpeakerCalls).toHaveLength(1);
    const confirmYes = container.querySelector('[data-testid="speaker-merge-confirm-yes"]');
    expect(confirmYes).not.toBeNull();
    await act(async () => {
      confirmYes?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(client.nameSpeakerCalls).toHaveLength(2);
    expect(client.nameSpeakerCalls[1]).toEqual({ meetingId: 'm1', label: 'Speaker 3', name: 'Anh Minh', confirmMerge: true });
  });
});

describe('hoisted row labels and aria-label parity (#7712)', () => {
  it('renders exact seekTo, editLine, mergeUpLine, markLine and unmarkLine aria-labels in en and vi', () => {
    const draftLines: Transcript = {
      meetingId: 'm1',
      isRecorder: true,
      stage: 'draft',
      segments: [
        segment('d1', 65.4, 'Dòng đầu'),
        segment('d2', 3725, 'Dòng sau', { corrected: true }),
      ],
    };
    const publishedLines: Transcript = {
      meetingId: 'm1',
      isRecorder: false,
      stage: 'published',
      segments: [
        segment('p1', 65.4, 'Đã công bố 1', { stage: 'published' }),
        segment('p2', 3725, 'Đã công bố 2', { stage: 'published' }),
      ],
    };

    try {
      for (const locale of ['en', 'vi'] as const) {
        const messages = locale === 'en' ? en : viMessages;
        const draftHtml = render(draftLines, locale, false, () => undefined);
        expect(draftHtml, locale).toContain(`aria-label="${messages.meetings.transcript.seekTo.replace('{time}', '1:05')}"`);
        expect(draftHtml, locale).toContain(`aria-label="${messages.meetings.transcript.seekTo.replace('{time}', '1:02:05')}"`);
        expect(draftHtml, locale).toContain(`aria-label="${messages.meetings.transcript.editLine.replace('{time}', '1:05')}"`);
        expect(draftHtml, locale).toContain(`aria-label="${messages.meetings.transcript.editLine.replace('{time}', '1:02:05')}"`);
        expect(draftHtml, locale).toContain(`aria-label="${messages.meetings.transcript.mergeUpLine.replace('{time}', '1:02:05')}"`);
        expect(draftHtml, locale).toContain(messages.meetings.transcript.corrected);
        expect(draftHtml, locale).toContain('max-md:min-h-11');

        client.current.setQueryData(['meetings', 'highlight', 'list'], {
          highlights: [{ id: 'h1', startSeconds: 65, endSeconds: 65, mine: true }],
        });
        const publishedHtml = render(publishedLines, locale, false, () => undefined);
        expect(publishedHtml, locale).toContain(`aria-label="${messages.meetings.highlights.unmarkLine.replace('{time}', '1:05')}"`);
        expect(publishedHtml, locale).toContain(`aria-label="${messages.meetings.highlights.markLine.replace('{time}', '1:02:05')}"`);
        expect(publishedHtml, locale).toContain(`title="${messages.meetings.highlights.markHint}"`);
        expect(publishedHtml, locale).toContain(`>${messages.meetings.highlights.marked}</button>`);
        expect(publishedHtml, locale).toContain(`>${messages.meetings.highlights.mark}</button>`);
      }
    } finally {
      client.current.removeQueries({ queryKey: ['meetings', 'highlight', 'list'] });
    }
  });
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function setFieldValue(node: FakeDomNode, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  setter?.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function pickSelectValue(node: FakeDomNode, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  for (const opt of node.options) opt.selected = opt.value === value;
  setter?.call(node, value);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function LineEditorHarness({
  seg,
  onSave,
}: {
  seg: Transcript['segments'][number];
  onSave: (input: { segmentId: string; beforeText: string; text?: string | undefined; speakerLabel?: string | undefined }) => Promise<void>;
}) {
  const t = useTranslations('meetings.transcript');
  const th = useTranslations('meetings.highlights');
  return (
    <ul>
      <TranscriptLine
        segment={seg}
        editable
        focused={false}
        markable={false}
        markCovered={false}
        markPressed={false}
        markBusy={false}
        onMarkClick={() => undefined}
        onSave={onSave}
        t={t}
        th={th}
      />
    </ul>
  );
}

describe('Cross-meeting isolation and background refetch preservation (#9993)', () => {
  const domHarness = createScopedDomHarness(() => {
    client.correctCalls.length = 0;
    client.nameSpeakerCalls.length = 0;
    client.mergeLinesCalls.length = 0;
    client.speakerGuessCalls.length = 0;
    client.speakerGuessResponse = { state: 'none', errorCode: null, guesses: [], dropped: 0 };
    client.correctHandler = null;
    client.nameSpeakerHandler = null;
    client.mergeLinesHandler = null;
    client.speakerGuessHandler = null;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    client.current.clear();
  });

  function seedMeeting(
    meetingId: string,
    transcript: Transcript,
    opts?: {
      translationTargets?: ('en' | 'ja' | 'zh' | 'ko' | 'vi')[];
      wordMatchSegmentId?: string;
    },
  ) {
    client.current.setQueryData(['meetings', 'transcript', 'get', meetingId], transcript);
    client.current.setQueryData(['meetings', 'transcript', 'status', meetingId], {
      meetingId,
      enabled: false,
      state: 'none',
      runId: null,
      errorCode: null,
    });
    client.current.setQueryData(['meetings', 'transcript', 'redactCandidates', meetingId], { candidates: [], truncated: false });
    client.current.setQueryData(['meetings', 'highlight', 'list', meetingId], { meetingId, highlights: [] });
    client.current.setQueryData(['meetings', 'get', meetingId], {
      id: meetingId,
      recorderUserId: 'u1',
      readers: [],
    });
    client.current.setQueryData(['org', 'get'], {
      role: 'member',
      members: [{ userId: 'u1', displayName: 'Anh Minh', email: 'minh@example.com' }],
    });
    client.current.setQueryData(['meetings', 'links', 'list', meetingId], []);
    client.current.setQueryData(['meetings', 'results', 'speakerGuessStatus', meetingId], {
      meetingId,
      available: true,
      reason: null,
      estimate: { inputTokens: 100, outputTokens: 50, cost: null },
    });
    client.current.setQueryData(['ai', 'meter'], {
      aiOn: true,
      state: 'ok',
      percent: 10,
      scope: null,
      resetAt: '2026-12-01T00:00:00Z',
    });
    const targets = opts?.translationTargets ?? ['en', 'ja'];
    const baseTranslationStatus: TranscriptTranslationStatus = {
      meetingId,
      stage: transcript.stage === 'draft' ? 'draft' : 'published',
      enabled: true,
      reason: null,
      from: 'vi',
      targets,
      to: 'en',
      lines: transcript.segments.length,
      translated: 0,
      stale: 0,
      remaining: transcript.segments.length,
      chunksTotal: 1,
      chunksDone: 0,
      state: 'none',
      runId: null,
      errorCode: null,
      estimate: null,
    };
    client.current.setQueryData(['meetings', 'translation', 'transcriptStatus', meetingId], baseTranslationStatus);
    for (const lang of targets) {
      client.current.setQueryData(['meetings', 'translation', 'transcriptStatus', meetingId, lang], {
        ...baseTranslationStatus,
        to: lang,
      });
      client.current.setQueryData(['meetings', 'translation', 'transcriptGet', meetingId, lang], {
        meetingId,
        to: lang,
        parts: [],
      });
    }
    client.current.setQueryData(['meetings', 'translation', 'transcriptGet', meetingId], {
      meetingId,
      to: 'en',
      parts: [],
    });
    client.current.setQueryData(['meetings', 'transcript', 'wordMatches', meetingId], {
      meetingId,
      from: 'Crôp',
      matches: opts?.wordMatchSegmentId ? [{ segmentId: opts.wordMatchSegmentId, occurrences: 1, version: 'v1' }] : [],
      capped: false,
    });
    client.current.setQueryData(['meetings', 'transcript', 'wordLookalikesStatus', meetingId], {
      available: false,
      reason: 'off',
      estimate: null,
    });
  }

  it('preserves unsaved text edits on speakerLabel refetch, preserves unsaved speaker edits on text refetch, resets on segment.id change, and disables Cancel while saving', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    let activeSave = createDeferred<void>();
    const onSave = vi.fn(() => activeSave.promise);

    const renderLine = async (seg: Transcript['segments'][number]) => {
      await act(async () => {
        root.render(
          <IntlProvider locale="en" messages={catalog('en')}>
            <LineEditorHarness seg={seg} onSave={onSave} />
          </IntlProvider>,
        );
      });
    };

    await renderLine(segment('s1', 0, 'Original draft text', { speakerLabel: 'Lan' }));

    const editBtn = container.querySelector(`button[aria-label="${en.meetings.transcript.editLine.replace('{time}', '0:00')}"]`);
    expect(editBtn).not.toBeNull();
    await act(async () => {
      editBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    const textarea = container.querySelector(`textarea[aria-label="${en.meetings.transcript.text}"]`);
    const speakerInput = container.querySelector(`input[aria-label="${en.meetings.transcript.speaker}"]`);
    expect(textarea).not.toBeNull();
    expect(speakerInput).not.toBeNull();

    // User edits text only; background poll updates speakerLabel -> unsaved text is preserved while clean speaker updates.
    await act(async () => {
      if (textarea) setFieldValue(textarea, 'Unsaved edited line');
    });
    await renderLine(segment('s1', 0, 'Original draft text', { speakerLabel: 'Chị Lan' }));
    expect(container.querySelector(`textarea[aria-label="${en.meetings.transcript.text}"]`)?.value).toBe('Unsaved edited line');
    expect(container.querySelector(`input[aria-label="${en.meetings.transcript.speaker}"]`)?.value).toBe('Chị Lan');

    // User now edits speaker too; background poll updates text -> both dirty fields stay intact.
    await act(async () => {
      const spk = container.querySelector(`input[aria-label="${en.meetings.transcript.speaker}"]`);
      if (spk) setFieldValue(spk, 'Anh Minh');
    });
    await renderLine(segment('s1', 0, 'Server updated text', { speakerLabel: 'Chị Lan' }));
    expect(container.querySelector(`textarea[aria-label="${en.meetings.transcript.text}"]`)?.value).toBe('Unsaved edited line');
    expect(container.querySelector(`input[aria-label="${en.meetings.transcript.speaker}"]`)?.value).toBe('Anh Minh');

    // Changing segment.id resets both dirty flags and field values to the new segment.
    await renderLine(segment('s2', 10, 'Brand new line', { speakerLabel: 'Hùng' }));
    expect(container.querySelector(`textarea[aria-label="${en.meetings.transcript.text}"]`)?.value).toBe('Brand new line');
    expect(container.querySelector(`input[aria-label="${en.meetings.transcript.speaker}"]`)?.value).toBe('Hùng');

    // Symmetric check: editing speaker only while background poll updates text preserves speaker and syncs clean text.
    await act(async () => {
      const spk = container.querySelector(`input[aria-label="${en.meetings.transcript.speaker}"]`);
      if (spk) setFieldValue(spk, 'Chú Hùng');
    });
    await renderLine(segment('s2', 10, 'Brand new line v2', { speakerLabel: 'Hùng' }));
    expect(container.querySelector(`textarea[aria-label="${en.meetings.transcript.text}"]`)?.value).toBe('Brand new line v2');
    expect(container.querySelector(`input[aria-label="${en.meetings.transcript.speaker}"]`)?.value).toBe('Chú Hùng');

    // While saving is in flight, Cancel is disabled and cannot close the editor.
    await act(async () => {
      const ta = container.querySelector(`textarea[aria-label="${en.meetings.transcript.text}"]`);
      if (ta) setFieldValue(ta, 'Brand new edited line');
    });
    const saveBtn = container.querySelectorAll('button').find((b) => b.textContent === en.meetings.transcript.save);
    expect(saveBtn).toBeDefined();
    await act(async () => {
      saveBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(onSave).toHaveBeenCalledTimes(1);

    const cancelBtn = container.querySelectorAll('button').find((b) => b.textContent === en.meetings.transcript.cancel);
    expect(cancelBtn).toBeDefined();
    expect(cancelBtn?.hasAttribute('disabled')).toBe(true);
    await act(async () => {
      cancelBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector(`textarea[aria-label="${en.meetings.transcript.text}"]`)).not.toBeNull();

    // Resolving save while mounted closes the editor.
    await act(async () => {
      activeSave.resolve();
      await flushMicrotasks();
    });
    expect(container.querySelector(`textarea[aria-label="${en.meetings.transcript.text}"]`)).toBeNull();

    // Unmounting mid-save guards post-await callbacks cleanly without throwing.
    activeSave = createDeferred<void>();
    const editAgain = container.querySelector(`button[aria-label="${en.meetings.transcript.editLine.replace('{time}', '0:10')}"]`);
    await act(async () => {
      editAgain?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await act(async () => {
      const ta = container.querySelector(`textarea[aria-label="${en.meetings.transcript.text}"]`);
      if (ta) setFieldValue(ta, 'Mid-save unmount edit');
    });
    const saveAgain = container.querySelectorAll('button').find((b) => b.textContent === en.meetings.transcript.save);
    await act(async () => {
      saveAgain?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await act(async () => {
      root.render(null);
    });
    await act(async () => {
      activeSave.resolve();
      await flushMicrotasks();
    });
  });

  it('clears SpeakerMergeBar guesses, statusText, guestName, and pendingMerge when switching from Meeting A to Meeting B with the same Speaker 1 label', async () => {
    const m1Segments = [
      segment('m1-s1', 0, 'Xin chào từ cuộc họp A', { speakerLabel: 'Speaker 1' }),
      segment('m1-s2', 5, 'Mình là Minh', { speakerLabel: 'Anh Minh' }),
    ];
    const m2Segments = [
      segment('m2-s1', 0, 'Xin chào từ cuộc họp B', { speakerLabel: 'Speaker 1' }),
      segment('m2-s2', 5, 'Minh ở cuộc họp B', { speakerLabel: 'Anh Minh' }),
    ];
    seedMeeting('m1', { meetingId: 'm1', isRecorder: true, stage: 'draft', segments: m1Segments });
    seedMeeting('m2', { meetingId: 'm2', isRecorder: true, stage: 'draft', segments: m2Segments });
    client.speakerGuessResponse = {
      state: 'ready',
      errorCode: null,
      guesses: [
        {
          label: 'Speaker 1',
          suggestedName: 'Khách mời Tuấn',
          contactId: null,
          kind: 'guest',
          confidence: 'high',
          seconds: 0,
          reason: 'Người nói tự giới thiệu tên Tuấn ở cuộc họp A.',
        },
      ],
      dropped: 0,
    };

    const body = domHarness.installScopedDom();
    (globalThis as unknown as { location: { pathname: string; search: string } }).location = { pathname: '/acme/meetings/m1', search: '' };
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const renderMeeting = async (meetingId: string) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client.current}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <MeetingTranscript meetingId={meetingId} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };

    await renderMeeting('m1');

    // Run AI speaker guess on Meeting A and apply a custom guest rename to populate statusText.
    const trigger = container.querySelector('[data-testid="speaker-guess-trigger"]');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(container.querySelectorAll('[data-testid="speaker-guess-card"]')).toHaveLength(1);

    const guestInput = container.querySelector(`input[placeholder="${viMessages.meetings.transcript.speakers.guestPlaceholder}"]`);
    expect(guestInput).not.toBeNull();
    await act(async () => {
      if (guestInput) setFieldValue(guestInput, 'Khách A');
    });
    const form = guestInput?.closest('form');
    await act(async () => {
      form?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="speaker-merge-status"]')?.textContent).not.toBe('');

    // Switch to Meeting B (also containing Speaker 1): guesses and statusText must be cleared.
    await renderMeeting('m2');
    expect(container.querySelectorAll('[data-testid="speaker-guess-card"]')).toHaveLength(0);
    expect(container.querySelector('[data-testid="speaker-merge-status"]')?.textContent).toBe('');
    expect(container.querySelector('[data-testid="speaker-merge-confirm"]')).toBeNull();

    // Now test pendingMerge + defensive unkeyed SpeakerMergeBar async guards when switching mid-flight.
    let deferredGuess = createDeferred<SpeakerGuessAnswer>();
    let deferredRename = createDeferred<unknown>();
    client.speakerGuessHandler = () => deferredGuess.promise;
    client.nameSpeakerHandler = () => deferredRename.promise;

    const renderUnkeyedBar = async (meetingId: string, segs: readonly Transcript['segments'][number][]) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client.current}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <SpeakerMergeBar meetingId={meetingId} segments={segs} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };

    await renderUnkeyedBar('m1', m1Segments);
    // Start in-flight guess on Meeting A and a non-confirmMerge guest rename (to test SPEAKER_NAME_TAKEN onError guard).
    const unkeyedTrigger = container.querySelector('[data-testid="speaker-guess-trigger"]');
    await act(async () => {
      unkeyedTrigger?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const unkeyedGuest = container.querySelector(`input[placeholder="${viMessages.meetings.transcript.speakers.guestPlaceholder}"]`);
    await act(async () => {
      if (unkeyedGuest) setFieldValue(unkeyedGuest, 'Khách B');
    });
    await act(async () => {
      unkeyedGuest?.closest('form')?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });

    // Switch Meeting A -> Meeting B while both mutations are still in flight.
    await renderUnkeyedBar('m2', m2Segments);
    expect(container.querySelector('[data-testid="speaker-merge-confirm"]')).toBeNull();
    expect(container.querySelector('[data-testid="speaker-merge-status"]')?.textContent).toBe('');
    expect(container.querySelector(`input[placeholder="${viMessages.meetings.transcript.speakers.guestPlaceholder}"]`)?.value).toBe('');

    // Late resolution of Meeting A's guess and late SPEAKER_NAME_TAKEN rejection of Meeting A's rename must NOT leak into Meeting B.
    await act(async () => {
      deferredGuess.resolve(client.speakerGuessResponse);
      deferredRename.reject({ code: 'SPEAKER_NAME_TAKEN' });
      await flushMicrotasks();
    });
    expect(container.querySelectorAll('[data-testid="speaker-guess-card"]')).toHaveLength(0);
    expect(container.querySelector('[data-testid="speaker-merge-confirm"]')).toBeNull();
    expect(container.querySelector('[data-testid="speaker-merge-status"]')?.textContent).toBe('');

    // Also verify pendingMerge clears on meeting switch and a late-resolving rename does not leak statusText into Meeting B.
    deferredGuess = createDeferred<SpeakerGuessAnswer>();
    deferredRename = createDeferred<unknown>();
    await renderUnkeyedBar('m1', m1Segments);
    const attendeePick = container.querySelector('[data-testid="speaker-pick-attendee"]');
    await act(async () => {
      attendeePick?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="speaker-merge-confirm"]')).not.toBeNull();
    const confirmYes = container.querySelector('[data-testid="speaker-merge-confirm-yes"]');
    await act(async () => {
      confirmYes?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    await renderUnkeyedBar('m2', m2Segments);
    expect(container.querySelector('[data-testid="speaker-merge-confirm"]')).toBeNull();
    await act(async () => {
      deferredRename.resolve({ meetingId: 'm1', label: 'Speaker 1', name: 'Anh Minh', lines: 1 });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="speaker-merge-status"]')?.textContent).toBe('');
  });

  it('resets translation target, WordFixOffer, and merge status on meeting switch and ignores late-resolving save/merge callbacks', async () => {
    seedMeeting(
      'm1',
      {
        meetingId: 'm1',
        isRecorder: true,
        stage: 'draft',
        segments: [
          segment('m1-s1', 0, 'Xin chào Crôp', { speakerLabel: 'Lan' }),
          segment('m1-s2', 10, 'Crôp gửi báo giá', { speakerLabel: 'Lan' }),
        ],
      },
      { translationTargets: ['en', 'ja'], wordMatchSegmentId: 'm1-s2' },
    );
    seedMeeting(
      'm2',
      {
        meetingId: 'm2',
        isRecorder: true,
        stage: 'draft',
        segments: [
          segment('m2-s1', 0, 'Crôp họp tuần sau', { speakerLabel: 'Hùng' }),
          segment('m2-s2', 10, 'Chốt kế hoạch', { speakerLabel: 'Hùng' }),
        ],
      },
      { translationTargets: ['en', 'ja'], wordMatchSegmentId: 'm2-s1' },
    );

    const body = domHarness.installScopedDom();
    (globalThis as unknown as { location: { pathname: string; search: string } }).location = { pathname: '/acme/meetings/m1', search: '' };
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const renderMeeting = async (meetingId: string) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client.current}>
            <IntlProvider locale="en" messages={catalog('en')}>
              <MeetingTranscript meetingId={meetingId} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };

    await renderMeeting('m1');

    const translationTargetSelect = () =>
      container.querySelector('[data-testid="translation-target"]')?.querySelector('select') ?? null;

    // 1. Pick Japanese translation target on Meeting A.
    const targetSelect = translationTargetSelect();
    expect(targetSelect).not.toBeNull();
    expect(targetSelect?.value).toBe('en');
    await act(async () => {
      if (targetSelect) pickSelectValue(targetSelect, 'ja');
    });
    expect(translationTargetSelect()?.value).toBe('ja');

    // 2. Edit a word on Meeting A so WordFixOffer appears.
    const editBtn = container.querySelector(`button[aria-label="${en.meetings.transcript.editLine.replace('{time}', '0:00')}"]`);
    await act(async () => {
      editBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await act(async () => {
      const ta = container.querySelector(`textarea[aria-label="${en.meetings.transcript.text}"]`);
      if (ta) setFieldValue(ta, 'Xin chào Ludy');
    });
    const saveBtn = container.querySelectorAll('button').find((b) => b.textContent === en.meetings.transcript.save);
    await act(async () => {
      saveBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    // Flush WordFixOffer's mount-time staleTime: 0 wordMatches refetch cleanly.
    await act(async () => {
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="word-fix"]')).not.toBeNull();

    // 3. Merge adjacent same-speaker line on Meeting A so mergeStatus appears.
    const mergeUpBtn = container.querySelector('[data-testid="transcript-merge-up"]');
    await act(async () => {
      mergeUpBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="transcript-merge-status"]')?.textContent).toBe(en.meetings.transcript.mergedUp);

    // 4. Switch to Meeting B: translation target resets to default ('en'), WordFixOffer and mergeStatus clear.
    await renderMeeting('m2');
    expect(translationTargetSelect()?.value).toBe('en');
    expect(container.querySelector('[data-testid="word-fix"]')).toBeNull();
    expect(container.querySelector('[data-testid="transcript-merge-status"]')?.textContent).toBe('');

    // 5. Switch back to Meeting A and start in-flight handleSaveLine + mergeLinesMutation, then switch to Meeting B before they resolve.
    const deferredSave = createDeferred<unknown>();
    const deferredMerge = createDeferred<unknown>();
    client.correctHandler = () => deferredSave.promise;
    client.mergeLinesHandler = () => deferredMerge.promise;

    await renderMeeting('m1');
    const editAgain = container.querySelector(`button[aria-label="${en.meetings.transcript.editLine.replace('{time}', '0:00')}"]`);
    await act(async () => {
      editAgain?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await act(async () => {
      const ta = container.querySelector(`textarea[aria-label="${en.meetings.transcript.text}"]`);
      if (ta) setFieldValue(ta, 'Xin chào Ludy');
    });
    const saveAgain = container.querySelectorAll('button').find((b) => b.textContent === en.meetings.transcript.save);
    await act(async () => {
      saveAgain?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const mergeAgain = container.querySelector('[data-testid="transcript-merge-up"]');
    await act(async () => {
      mergeAgain?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="transcript-merge-up"]')?.hasAttribute('disabled')).toBe(true);

    // Switch to Meeting B while both calls are pending.
    await renderMeeting('m2');
    expect(container.querySelector('[data-testid="transcript-merge-up"]')?.hasAttribute('disabled')).toBe(false);

    // Resolve both stale Meeting A calls: neither WordFixOffer nor mergeStatus may leak into Meeting B.
    await act(async () => {
      deferredSave.resolve({});
      deferredMerge.resolve({
        meetingId: 'm1',
        mergedSegmentId: 'merged-1',
        removedSegmentIds: ['m1-s1', 'm1-s2'],
        startSeconds: 0,
        endSeconds: 15,
        speakerLabel: 'Lan',
        text: 'Merged',
      });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="word-fix"]')).toBeNull();
    expect(container.querySelector('[data-testid="transcript-merge-status"]')?.textContent).toBe('');
  });
});
