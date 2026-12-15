// SPDX-License-Identifier: AGPL-3.0-only
// Server-rendered component tests for the chat recap of published minutes (#8896):
//   - the button shows only when there is something to recap; the dialog body shows the code-built list with AI off, the checked AI wording, the fallback note and the cut hint
//   - Copy puts the lines, one to a line, on the clipboard, and says so when the clipboard refuses.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ChatRecapAnswer, ChatRecapStatus } from '@ludy/kernel-contract';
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

const { ChatRecapBody, MeetingChatRecap, chatRecapRunCodeOf, copyRecap } = await import('../src/components/meeting-chat-recap.tsx');

const escaped = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');

const LINES = ['• Chốt ngân sách chiến dịch tháng 12.', '• Giữ lịch phát hành vào thứ sáu.', '• Gửi báo giá cho khách A (Lan, thứ năm)', '• Rà soát tài liệu ra mắt (An, thứ sáu)'];

const status = (over: Partial<ChatRecapStatus> = {}): ChatRecapStatus => ({
  meetingId: 'm1',
  ready: true,
  notReadyReason: null,
  lines: LINES,
  shortLines: LINES.slice(0, 3),
  total: 4,
  available: true,
  reason: null,
  estimate: { inputTokens: 1500, outputTokens: 300, cost: '0.0042' },
  ...over,
});

function renderButton(data: ChatRecapStatus | null, locale: 'en' | 'vi' = 'en') {
  if (data) client.current.setQueryData(['meetings', 'chatRecap', 'status'], data);
  else client.current.removeQueries({ queryKey: ['meetings', 'chatRecap', 'status'] });
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <I18nProvider>
        <MeetingChatRecap meetingId="m1" />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

function renderBody(over: { status?: ChatRecapStatus; answer?: ChatRecapAnswer; shorter?: boolean; copied?: boolean; copyFailed?: boolean; running?: boolean; error?: string | null } = {}, locale: 'en' | 'vi' = 'en') {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <ChatRecapBody
        status={over.status ?? status()}
        answer={over.answer}
        shorter={over.shorter ?? false}
        running={over.running ?? false}
        copied={over.copied ?? false}
        copyFailed={over.copyFailed ?? false}
        error={over.error ?? null}
        onAsk={() => undefined}
        onToggleShorter={() => undefined}
        onCopy={() => undefined}
      />
    </I18nProvider>,
  );
}

describe('MeetingChatRecap button (#8896)', () => {
  it('shows the button only when there is something to recap', () => {
    expect(renderButton(null)).toBe('');
    expect(renderButton(status({ ready: false, notReadyReason: 'not_published', lines: [], shortLines: [], total: 0, available: false }))).toBe('');
    expect(renderButton(status({ ready: false, notReadyReason: 'redacted', lines: [], shortLines: [], total: 0, available: false }))).toBe('');
    expect(renderButton(status({ ready: false, notReadyReason: 'empty', lines: [], shortLines: [], total: 0, available: false }))).toBe('');
    const html = renderButton(status());
    expect(html).toContain('data-testid="meeting-chat-recap"');
    expect(html).toContain(escaped(en.meetings.chatRecap.open));
    expect(renderButton(status(), 'vi')).toContain('Tóm tắt cho nhóm chat');
  });

  it('shows the button with AI off, forbidden or out of budget: the code-built list does not need AI', () => {
    for (const reason of ['off', 'forbidden', 'paused', 'budget'] as const) {
      expect(renderButton(status({ available: false, reason, estimate: null })), reason).toContain(escaped(en.meetings.chatRecap.open));
    }
  });
});

describe('ChatRecapBody (#8896)', () => {
  it('shows the code-built list, the Copy and Shorter buttons, and asking AI with its estimate', () => {
    const html = renderBody();
    expect(html).toContain('data-testid="chat-recap-lines"');
    for (const line of LINES) expect(html).toContain(escaped(line));
    expect(html).toContain(escaped(en.meetings.chatRecap.codeBuilt));
    expect(html).toContain('data-testid="chat-recap-copy"');
    expect(html).toContain(en.meetings.chatRecap.copy);
    expect(html).toContain('data-testid="chat-recap-shorter"');
    expect(html).toContain(en.meetings.chatRecap.shorter);
    expect(html).toContain('data-testid="chat-recap-ask"');
    expect(html).toContain(en.meetings.chatRecap.askAi);
    expect(html).toContain('data-testid="chat-recap-estimate"');
    expect(html).not.toContain('data-testid="chat-recap-cut"');
    expect(html).not.toContain(escaped(en.meetings.chatRecap.fromAi));
  });

  it('shows the short list when shorter, with the way back to the full one, and says when the recap is cut', () => {
    const html = renderBody({ shorter: true, status: status({ total: 9 }) });
    expect(html).toContain(escaped(LINES[2] as string));
    expect(html).not.toContain(escaped(LINES[3] as string));
    expect(html).toContain(en.meetings.chatRecap.fuller);
    expect(html).toContain('data-testid="chat-recap-cut"');
    expect(html).toContain('Showing 3 of 9 items');
  });

  it('shows the lines the checked AI wording wrote, labelled as AI\'s, in place of the built list', () => {
    const html = renderBody({ answer: { state: 'written', errorCode: null, lines: ['• Nhóm chốt ngân sách tháng 12.', '• An rà soát tài liệu ra mắt.'], total: 4, dropped: 0 } });
    expect(html).toContain(escaped(en.meetings.chatRecap.fromAi));
    expect(html).toContain(escaped(en.meetings.chatRecap.aiNote));
    expect(html).toContain('• An rà soát tài liệu ra mắt.');
    expect(html).not.toContain(escaped(LINES[0] as string));
    expect(html).toContain(en.meetings.chatRecap.askAgain);
  });

  it('shows the built list with the reason when the AI answer fell back', () => {
    const html = renderBody({ answer: { state: 'fallback', errorCode: 'CHAT_RECAP_TIMEOUT', lines: LINES, total: 4, dropped: 0 } });
    expect(html).toContain(escaped(en.meetings.chatRecap.fallbackNote));
    expect(html).toContain('data-testid="chat-recap-code"');
    expect(html).toContain(escaped(en.meetings.chatRecap.codes.CHAT_RECAP_TIMEOUT));
    expect(html).toContain(escaped(LINES[0] as string));
    // A line that failed a check and no error code: the note only.
    const checked = renderBody({ answer: { state: 'fallback', errorCode: null, lines: LINES, total: 4, dropped: 2 } });
    expect(checked).toContain(escaped(en.meetings.chatRecap.fallbackNote));
    expect(checked).not.toContain('data-testid="chat-recap-code"');
  });

  it('does not offer AI when it is not available, and says why', () => {
    const forbidden = renderBody({ status: status({ available: false, reason: 'forbidden', estimate: null }) });
    expect(forbidden).not.toContain('data-testid="chat-recap-ask"');
    expect(forbidden).not.toContain('data-testid="chat-recap-estimate"');
    expect(forbidden).toContain(escaped(en.meetings.chatRecap.blockedForbidden));
    expect(renderBody({ status: status({ available: false, reason: 'paused', estimate: null }) })).toContain(escaped(en.meetings.chatRecap.blockedPaused));
    expect(renderBody({ status: status({ available: false, reason: 'budget', estimate: null }) })).toContain(escaped(en.meetings.chatRecap.blockedBudget));
    // Off: nothing to explain, the list simply has no AI button.
    const off = renderBody({ status: status({ available: false, reason: 'off', estimate: null }) });
    expect(off).not.toContain('data-testid="chat-recap-ask"');
    expect(off).not.toContain('data-testid="chat-recap-blocked"');
  });

  it('shows Copy done, a failed copy and a running ask', () => {
    expect(renderBody({ copied: true })).toContain(en.meetings.chatRecap.copied);
    expect(renderBody({ copyFailed: true })).toContain(escaped(en.meetings.chatRecap.copyError));
    expect(renderBody({ running: true })).toContain(escaped(en.meetings.chatRecap.running));
    expect(renderBody({ error: 'Boom' })).toContain('Boom');
  });

  it('reads in Vietnamese: the estimate in tokens and cost, the copy button and the AI note', () => {
    const html = renderBody({}, 'vi');
    expect(html).toContain('1.800 token (khoảng 0,0042)');
    expect(html).toContain(viMessages.meetings.chatRecap.copy);
    expect(html).toContain(viMessages.meetings.chatRecap.shorter);
    const written = renderBody({ answer: { state: 'written', errorCode: null, lines: ['• Nhóm chốt ngân sách tháng 12.'], total: 4, dropped: 0 } }, 'vi');
    expect(written).toContain(escaped(viMessages.meetings.chatRecap.aiNote));
  });
});

describe('copyRecap (#8896)', () => {
  it('writes the lines, one to a line, and reports success', async () => {
    const writeText = vi.fn(async () => undefined);
    expect(await copyRecap(LINES, { writeText })).toBe(true);
    expect(writeText).toHaveBeenCalledWith(LINES.join('\n'));
  });

  it('reports failure when the clipboard is missing or refuses', async () => {
    expect(await copyRecap(LINES, undefined)).toBe(false);
    expect(await copyRecap(LINES, { writeText: async () => Promise.reject(new Error('denied')) })).toBe(false);
  });

  it('names the codes it words and falls back to the default for any other', () => {
    expect(chatRecapRunCodeOf('CHAT_RECAP_TIMEOUT')).toBe('CHAT_RECAP_TIMEOUT');
    expect(chatRecapRunCodeOf('AI_BUDGET_EXHAUSTED')).toBe('AI_BUDGET_EXHAUSTED');
    expect(chatRecapRunCodeOf('SOMETHING_ELSE')).toBe('default');
    expect(chatRecapRunCodeOf(null)).toBe('default');
  });
});
