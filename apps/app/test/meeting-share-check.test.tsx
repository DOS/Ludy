// SPDX-License-Identifier: AGPL-3.0-only
// Server-rendered component tests for the check of published minutes before they are shared (#9049):
//   - the section shows only for the recorder of a meeting with published minutes, with AI on; otherwise nothing, and the share tabs work as before
//   - the flagged lines show the published text with a fixed label, "nothing found" says it is not a clearance, and a failed check says it could not check
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ShareCheckAnswer, ShareCheckStatus } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';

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

const { MeetingShareCheck, ShareCheckBody, shareCheckRunCodeOf } = await import('../src/components/meeting-share-check.tsx');

const escaped = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');

const status = (over: Partial<ShareCheckStatus> = {}): ShareCheckStatus => ({
  meetingId: 'm1',
  ready: true,
  notReadyReason: null,
  lines: 5,
  skipped: 0,
  more: false,
  available: true,
  reason: null,
  estimate: { inputTokens: 2000, outputTokens: 120, cost: '0.0042' },
  ...over,
});

const answer = (over: Partial<ShareCheckAnswer> = {}): ShareCheckAnswer => ({ state: 'checked', errorCode: null, flags: [], checked: 5, skipped: 0, more: false, ...over });

function renderSection(data: ShareCheckStatus | null, locale: 'en' | 'vi' = 'en') {
  if (data) client.current.setQueryData(['meetings', 'shareCheck', 'status'], data);
  else client.current.removeQueries({ queryKey: ['meetings', 'shareCheck', 'status'] });
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <I18nProvider>
        <MeetingShareCheck meetingId="m1" />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

function renderBody(over: { status?: ShareCheckStatus; answer?: ShareCheckAnswer; running?: boolean; error?: string | null } = {}, locale: 'en' | 'vi' = 'en') {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <ShareCheckBody status={over.status ?? status()} answer={over.answer} running={over.running ?? false} error={over.error ?? null} onRun={() => undefined} />
    </I18nProvider>,
  );
}

describe('MeetingShareCheck section (#9049)', () => {
  it('shows only for the recorder of published minutes with AI on, and nothing otherwise', () => {
    expect(renderSection(null)).toBe('');
    for (const notReadyReason of ['not_recorder', 'not_published', 'empty'] as const) {
      expect(renderSection(status({ ready: false, notReadyReason, lines: 0, available: false })), notReadyReason).toBe('');
    }
    for (const reason of ['off', 'forbidden', 'paused', 'budget'] as const) {
      expect(renderSection(status({ available: false, reason, estimate: null })), reason).toBe('');
    }
    const html = renderSection(status());
    expect(html).toContain('data-testid="meeting-share-check"');
    expect(html).toContain(escaped(en.meetings.shareCheck.title));
    expect(html).toContain(en.meetings.shareCheck.run);
    expect(renderSection(status(), 'vi')).toContain(viMessages.meetings.shareCheck.title);
  });
});

describe('ShareCheckBody (#9049)', () => {
  it('before a click shows what will be read, the button and the estimate, and no result', () => {
    const html = renderBody({ status: status({ skipped: 2, more: true }) });
    expect(html).toContain('data-testid="share-check-lines"');
    expect(html).toContain('data-testid="share-check-skipped"');
    expect(html).toContain('data-testid="share-check-more"');
    expect(html).toContain('data-testid="share-check-run"');
    expect(html).toContain('data-testid="share-check-estimate"');
    // What is not checked is said before the click: the meeting title, the owners and the due dates still show on the public link and in the email.
    expect(html).toContain('data-testid="share-check-not-checked"');
    expect(html).toContain('not checked');
    for (const absent of ['share-check-flags', 'share-check-none', 'share-check-failed']) expect(html).not.toContain(`data-testid="${absent}"`);
    expect(renderBody({ status: status({ skipped: 0, more: false }) })).not.toContain('data-testid="share-check-skipped"');
  });

  it('shows each flagged line as the published text with its number, its kind and the fixed label of its category', () => {
    const html = renderBody({
      answer: answer({
        flags: [
          { n: 2, kind: 'decision', text: 'Giảm giá 20% cho khách B', category: 'internal_price' },
          { n: 4, kind: 'item', text: 'Nhắc Lan về việc đi trễ', category: 'about_person' },
        ],
      }),
    });
    expect(html).toContain('data-testid="share-check-flags"');
    expect(html.match(/data-testid="share-check-flag"/g)).toHaveLength(2);
    expect(html).toContain('Giảm giá 20% cho khách B');
    expect(html).toContain(escaped(en.meetings.shareCheck.categories.internal_price));
    expect(html).toContain(escaped(en.meetings.shareCheck.categories.about_person));
    expect(html).toContain(escaped(en.meetings.shareCheck.kinds.decision));
    expect(html).toContain('data-testid="share-check-note"');
    expect(html).toContain(en.meetings.shareCheck.again);
    expect(html).not.toContain(en.meetings.shareCheck.run);
    // The labels name the line: none of them judges the person.
    expect(en.meetings.shareCheck.categories.about_person).toBe('Remark about a specific person');
    expect(viMessages.meetings.shareCheck.categories.about_person).toBe('Nhận xét về một người cụ thể');
  });

  it('says that nothing found is not a clearance', () => {
    const html = renderBody({ answer: answer() });
    expect(html).toContain('data-testid="share-check-none"');
    expect(html).toContain('Read the minutes yourself before you share them');
    expect(html).not.toContain('data-testid="share-check-flags"');
    expect(renderBody({ answer: answer(), }, 'vi')).toContain('vẫn nên tự đọc lại biên bản');
  });

  it('says it could not check, and never "nothing found", when the check failed', () => {
    const html = renderBody({ answer: answer({ state: 'failed', errorCode: 'SHARE_CHECK_UNPARSABLE', checked: 5 }) });
    expect(html).toContain('data-testid="share-check-failed"');
    expect(html).toContain('could not check the minutes');
    expect(html).toContain('data-testid="share-check-code"');
    expect(html).toContain('did not have the expected form');
    expect(html).not.toContain('data-testid="share-check-none"');
    expect(html).not.toContain('data-testid="share-check-flags"');
    expect(renderBody({ answer: answer({ state: 'failed', errorCode: 'SOMETHING_ELSE' }) })).toContain('data-testid="share-check-code"');
  });

  it('shows a running state and a refusal of the command', () => {
    expect(renderBody({ running: true })).toContain('is reading');
    expect(renderBody({ error: 'Only the meeting recorder can check the minutes before sharing them' })).toContain('Only the meeting recorder can check');
  });

  it('maps a run code to a message and anything else to the default', () => {
    expect(shareCheckRunCodeOf('SHARE_CHECK_TIMEOUT')).toBe('SHARE_CHECK_TIMEOUT');
    expect(shareCheckRunCodeOf('AI_BUDGET_EXHAUSTED')).toBe('AI_BUDGET_EXHAUSTED');
    expect(shareCheckRunCodeOf('SOMETHING_ELSE')).toBe('default');
    expect(shareCheckRunCodeOf(null)).toBe('default');
  });
});
