// SPDX-License-Identifier: AGPL-3.0-only
// Hardening of the speaker analytics on a meeting's page (#11303): MeetingSpeakingStyle, MeetingTalkTime and TalkTimeLine render non-finite or negative figures and a malformed locale as safe
// fallbacks, show speaker names and filler words as clean plain text (no control or BiDi characters, a fallback for a blank name), keep unique rows for names that clean to the same text,
// read nothing for a blank meeting id, and drop a stale "Copied" when the sort order changes. All code-computed, no AI call.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpeakingStyle, Transcript } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  locale: null as string | null,
  copyResult: true,
  copied: [] as string[],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: state.client, errorMessage: String };
});

vi.mock('use-intl', async (importOriginal) => {
  const actual = await importOriginal<typeof import('use-intl')>();
  return { ...actual, useLocale: () => state.locale ?? actual.useLocale() };
});

vi.mock('../src/lib/meeting-analytics-workbench.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/meeting-analytics-workbench.ts')>();
  return {
    ...actual,
    copyAnalyticsText: async (text: string) => {
      state.copied.push(text);
      return state.copyResult;
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingSpeakingStyle } = await import('../src/components/meeting-speaking-style.tsx');
const { MeetingTalkTime, TalkTimeLine } = await import('../src/components/meeting-talk-time.tsx');

const domHarness = createScopedDomHarness();

type Style = SpeakingStyle['speakers'][number];
const speaker = (name: string, over: Partial<Style> = {}): Style => ({
  speaker: name,
  seconds: 120,
  words: 240,
  wordsPerMinute: 120,
  fillerWords: 8,
  fillerShare: 8 / 240,
  fillerTop: [{ word: 'ờ', count: 5 }],
  longestStretchSeconds: 75,
  ...over,
});
const answer = (speakers: Style[]): SpeakingStyle => ({ meetingId: 'm1', stage: 'published', speakers });

let n = 0;
const segment = (speakerLabel: string, startSeconds: number, endSeconds: number, text = 'Nội dung') => ({
  id: `s${(n += 1)}`,
  startSeconds,
  endSeconds,
  speakerLabel,
  text,
  stage: 'published' as const,
  corrected: false,
  source: 'ludy' as const,
});
const transcript = (segments: Transcript['segments']): Transcript => ({ meetingId: 'm1', isRecorder: false, stage: 'published', segments });

const wrap = (node: ReactNode, locale: 'en' | 'vi' = 'en') => (
  <QueryClientProvider client={state.client}>
    <IntlProvider locale={locale} messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);
const ssr = (node: ReactNode, locale: 'en' | 'vi' = 'en') => renderToStaticMarkup(wrap(node, locale));
const setStyle = (data: SpeakingStyle) => state.client.setQueryData(['meetings', 'speakingStyle', 'get'], data);
const setTranscript = (data: Transcript) => state.client.setQueryData(['meetings', 'transcript', 'get'], data);

beforeEach(() => {
  state.locale = null;
  state.copyResult = true;
  state.copied = [];
  state.client.clear();
});

describe('MeetingSpeakingStyle hardening (#11303)', () => {
  it('renders non-finite and negative figures as safe fallbacks', () => {
    setStyle(
      answer([
        speaker('Lan', { wordsPerMinute: Number.NaN, fillerWords: -3, fillerShare: Number.POSITIVE_INFINITY, longestStretchSeconds: Number.NaN }),
        speaker('Hùng', { wordsPerMinute: Number.NEGATIVE_INFINITY, fillerShare: -1, longestStretchSeconds: -20 }),
      ]),
    );
    const html = ssr(<MeetingSpeakingStyle meetingId="m1" />);
    expect(html).not.toContain('NaN');
    expect(html).not.toContain('Infinity');
    expect(html).toContain('0:00');
    expect(html).toContain('0.0%');
    expect(html).not.toMatch(/>-3</);
    expect(html).toMatch(/>0 <span/);
  });

  it('falls back to vi-VN when the locale tag is malformed', () => {
    state.locale = 'not a locale!!';
    setStyle(answer([speaker('Lan'), speaker('Hùng', { fillerShare: 0.034 })]));
    const html = ssr(<MeetingSpeakingStyle meetingId="m1" />);
    expect(html).toContain('3,4%');
  });

  it('cleans speaker names and filler words and keeps rows for names that clean to the same text', () => {
    setStyle(
      answer([
        speaker('La‮n\u0000', { fillerTop: [{ word: 'ờ​‮', count: 2 }, { word: '‮', count: 1 }] }),
        speaker('Lan', { wordsPerMinute: 90 }),
        speaker('‮​ '),
      ]),
    );
    const html = ssr(<MeetingSpeakingStyle meetingId="m1" />);
    for (const ch of ['\u0000', '\u200B', '\u202E']) expect(html).not.toContain(ch);
    expect(html.match(/data-testid="speaking-style-row"/g)).toHaveLength(3);
    expect(html).toContain('>La n<');
    // The column header and the blank-named row.
    expect(html.match(/>Speaker</g)).toHaveLength(2);
    expect(html).toContain('ờ ×2');
    expect(html).not.toContain('×1');
  });

  it('reads nothing for a blank meeting id', () => {
    setStyle(answer([speaker('Lan'), speaker('Hùng')]));
    expect(ssr(<MeetingSpeakingStyle meetingId="   " />)).toBe('');
  });
});

describe('MeetingTalkTime and TalkTimeLine hardening (#11303)', () => {
  it('merges invisible-corrupted duplicate speaker labels cleanly alongside other speakers', () => {
    setTranscript(transcript([segment('Lan', 0, 30), segment('Lan\u200B', 30, 45), segment('Hùng', 45, 60)]));
    const html = ssr(<MeetingTalkTime meetingId="m1" />);
    expect(html.match(/data-testid="talk-time-row"/g)).toHaveLength(2);
    expect(html).not.toContain('\u200B');
    expect(html).toContain('>75%<');
    expect(html).toContain('>25%<');
    expect(html).toContain('width:75%');
    expect(html).toContain('width:25%');
  });

  it('writes the summary line with clean names and excludes invisible-only speaker labels', () => {
    setTranscript(transcript([segment('Lan\u202E', 0, 30), segment('\u202E', 30, 45), segment('Hùng\u200B', 45, 60)]));
    const html = ssr(<TalkTimeLine meetingId="m1" />);
    expect(html).not.toContain('\u202E');
    expect(html).not.toContain('\u200B');
    expect(html).toContain('Lan 67%');
    expect(html).toContain('Hùng 33%');
    expect(html).not.toContain('Speaker');
  });

  it('falls back to vi-VN for the question rate when the locale tag is malformed', () => {
    state.locale = 'not a locale!!';
    setTranscript(transcript([segment('Lan', 0, 600, 'Có không?'), segment('Hùng', 600, 900)]));
    const html = ssr(<MeetingTalkTime meetingId="m1" />);
    expect(html).toContain('1,0');
  });

  it('reads nothing for a blank meeting id', () => {
    setTranscript(transcript([segment('Lan', 0, 30), segment('Hùng', 30, 45)]));
    expect(ssr(<MeetingTalkTime meetingId="" />)).toBe('');
    expect(ssr(<TalkTimeLine meetingId=" " />)).toBe('');
  });
});

describe('copy feedback (#11303)', () => {
  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  function mount(node: ReactNode) {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      container,
      render: async () => {
        await act(async () => {
          root.render(wrap(node));
        });
      },
    };
  }

  const click = async (target: FakeDomNode | null) => {
    expect(target).not.toBeNull();
    await act(async () => {
      target?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
  };

  it('drops a stale "Copied" when the talk-time sort order changes', async () => {
    setTranscript(transcript([segment('Lan', 0, 30), segment('Hùng', 30, 45, 'Sao?'), segment('Hùng', 45, 50, 'Thế à?')]));
    const { container, render } = mount(<MeetingTalkTime meetingId="m1" />);
    await render();
    await click(container.querySelector('[data-testid="talk-time-copy"]'));
    expect(state.copied).toHaveLength(1);
    expect(container.querySelector('[data-testid="talk-time-copy-status"]')?.textContent).toBe('Copied talk-time summary to clipboard.');
    await click(container.querySelector('[data-testid="talk-time-sort-questions"]'));
    expect(container.querySelector('[data-testid="talk-time-copy-status"]')?.textContent).toBe('');
    expect(container.querySelector('[data-testid="talk-time-copy"]')?.textContent).toBe('Copy talk-time summary');
  });

  it('shows a failed copy in the destructive color inside the polite live region', async () => {
    state.copyResult = false;
    setStyle(answer([speaker('Lan'), speaker('Hùng', { wordsPerMinute: 90 })]));
    const { container, render } = mount(<MeetingSpeakingStyle meetingId="m1" />);
    await render();
    await click(container.querySelector('[data-testid="speaking-style-copy"]'));
    const status = container.querySelector('[data-testid="speaking-style-copy-status"]');
    expect(status?.getAttribute('role')).toBe('status');
    expect(status?.getAttribute('aria-live')).toBe('polite');
    expect(status?.textContent).toBe('Could not copy to clipboard. Please try again.');
    expect(status?.getAttribute('class')).toContain('text-destructive');
    await click(container.querySelector('[data-testid="speaking-style-sort-fillerShare"]'));
    expect(container.querySelector('[data-testid="speaking-style-copy-status"]')?.textContent).toBe('');
  });
});
