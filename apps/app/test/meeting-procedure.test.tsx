// SPDX-License-Identifier: AGPL-3.0-only
// "Viết thành quy trình" on a meeting's page (#5888), rendered on the server with no network: with no status answer (AI off, not the recorder, no transcript) there is no card and no word about it; the proposal is shown
// first as Vy's draft, a title and numbered steps as plain text (markup in a step stays text), each with who does it and the times of the lines it rests on as a way to open them there; the one write is the explicit save,
// after which the card links to the note; "no procedure", a refused proposal and the fixed words of a failure are told in words, in Vietnamese and English.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { ProcedureAnswer, ProcedureSaved } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, ...rest }: { children?: unknown }) => <a {...(rest as object)}>{children as never}</a>,
}));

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

const { MeetingProcedure, ProcedureResult, procedureErrorCodeOf, procedureGoneCodes, procedureOutOfTalkOrder, procedureRunCodeOf } = await import('../src/components/meeting-procedure.tsx');

const wrap = (node: React.ReactNode, locale: 'en' | 'vi' = 'vi') =>
  renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
const gate = (enabled: boolean | null, props: { isRecorder: boolean; hasTranscript: boolean }, locale: 'en' | 'vi' = 'vi') => {
  client.current.clear();
  if (enabled !== null) client.current.setQueryData(['meetings', 'procedure', 'status'], { meetingId: 'm1', enabled, reason: enabled ? null : 'off' });
  return wrap(<MeetingProcedure slug="acme" meetingId="m1" onJump={() => undefined} {...props} />, locale);
};
const PROPOSAL = {
  title: 'Quy trình <b>báo giá</b>',
  steps: [
    { text: 'Gửi <i>bảng giá</i> cho khách.', who: 'Nam', cites: [10] },
    { text: 'Chờ khách xác nhận trong 3 ngày.', who: null, cites: [20, 3725] },
  ],
};
const RUN = '11111111-1111-4111-8111-111111111111';
const answer = (over: Partial<ProcedureAnswer> = {}): ProcedureAnswer => ({ runId: RUN, proposal: PROPOSAL, reason: null, errorCode: null, dropped: 0, ...over });
const SAVED: ProcedureSaved = { meetingId: 'm1', noteId: '22222222-2222-4222-8222-222222222222', revision: 1 };
const result = (a: ProcedureAnswer, over: { saved?: ProcedureSaved | null; saving?: boolean; saveError?: unknown } = {}, locale: 'en' | 'vi' = 'vi') =>
  wrap(<ProcedureResult answer={a} slug="acme" onJump={() => undefined} onSave={() => undefined} saving={over.saving ?? false} saved={over.saved ?? null} saveError={over.saveError ?? null} />, locale);

describe('who sees the card', () => {
  it('shows the card to the recorder of a meeting with a transcript when AI is on, in both languages', () => {
    const props = { isRecorder: true, hasTranscript: true };
    expect(gate(true, props)).toContain('Viết thành quy trình');
    expect(gate(true, props, 'en')).toContain('Write it as a procedure');
    expect(gate(true, props)).toContain('data-testid="procedure-run"');
  });
  it('shows nothing when AI is off, to a reader, with no transcript, or before the status is known', () => {
    expect(gate(false, { isRecorder: true, hasTranscript: true })).toBe('');
    expect(gate(true, { isRecorder: false, hasTranscript: true })).toBe('');
    expect(gate(true, { isRecorder: true, hasTranscript: false })).toBe('');
    expect(gate(null, { isRecorder: true, hasTranscript: true })).toBe('');
  });
});

describe('the proposal', () => {
  it('is shown first as Vy\'s draft with the title and the numbered steps as plain text, who does each and the time of each line it rests on', () => {
    const html = result(answer({ dropped: 2 }));
    expect(html).toContain('data-testid="procedure-draft"');
    expect(html).toContain('Đề xuất của Vy');
    expect([...html.matchAll(/data-testid="procedure-step"/g)]).toHaveLength(2);
    expect([...html.matchAll(/data-testid="procedure-jump"/g)]).toHaveLength(3);
    expect(html).toContain('<ol');
    expect(html).toContain('Người làm: Nam');
    expect([...html.matchAll(/data-testid="procedure-who"/g)]).toHaveLength(1);
    expect(html).toContain('0:10');
    expect(html).toContain('0:20');
    expect(html).toContain('1:02:05');
    // Markup in the title and a step stays text.
    expect(html).not.toContain('<b>');
    expect(html).not.toContain('<i>');
    expect(html).toContain('Quy trình &lt;b&gt;báo giá&lt;/b&gt;');
    expect(html).toContain('Gửi &lt;i&gt;bảng giá&lt;/i&gt; cho khách.');
    expect(html).toContain('Đã bỏ 2 bước');
    expect(html).toContain('chưa thành ghi chú');
  });

  it('offers one write only, the explicit save, and nothing else that writes, publishes or makes a task', () => {
    const html = result(answer(), {}, 'en');
    const buttons = [...html.matchAll(/<button[^>]*data-testid="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(buttons)).toEqual(new Set(['procedure-jump', 'procedure-save']));
    expect([...html.matchAll(/data-testid="procedure-save"/g)]).toHaveLength(1);
    expect(html).toContain('Save as a private note');
    expect(html).toContain('Vy&#x27;s proposal');
  });

  it('names each time button by what it does and keeps the visible time in the name, at a size a finger can hit (WCAG 2.5.3, 2.5.8)', () => {
    const html = result(answer(), {}, 'en');
    const buttons = [...html.matchAll(/<button[^>]*data-testid="procedure-jump"[^>]*>([^<]*)<\/button>/g)];
    expect(buttons).toHaveLength(3);
    for (const [tag, time] of buttons) {
      expect(tag).toContain(`aria-label="Open the transcript at ${time}"`);
      expect(tag).toContain('min-h-6');
      expect(tag).toContain('max-md:min-h-11');
    }
  });

  it('after the save shows that it is saved, links to the note and no longer offers the save', () => {
    const html = result(answer(), { saved: SAVED });
    expect(html).toContain('data-testid="procedure-saved"');
    expect(html).toContain('Đã lưu thành ghi chú riêng của bạn.');
    expect(html).toContain('data-testid="procedure-note-link"');
    expect(html).toContain('Mở ghi chú');
    expect(html).not.toContain('data-testid="procedure-save"');
    expect(html).not.toContain('chưa thành ghi chú');
  });

  it('shows the words of a refused save, and the save button while it is busy', () => {
    expect(result(answer(), { saveError: new Error('Quy trình này không còn qua được các bước kiểm tra') })).toContain('không còn qua được các bước kiểm tra');
    expect(result(answer(), { saving: true })).toContain('data-testid="procedure-save"');
  });

  it('has the words that announce how many steps came, in both languages', () => {
    expect(en.meetings.procedure.found).toContain('plural');
    expect(viMessages.meetings.procedure.found).toBe('{count, plural, other {# bước}}');
  });
});

describe('the save names the run only', () => {
  it('reads a refusal by its fixed code, and clears the proposal for a changed transcript, a gone run and an unreadable one only', () => {
    expect(procedureErrorCodeOf({ code: 'PROCEDURE_STALE' })).toBe('PROCEDURE_STALE');
    expect(procedureErrorCodeOf(new Error('x'))).toBeNull();
    expect(procedureErrorCodeOf(null)).toBeNull();
    expect(procedureGoneCodes).toEqual(['PROCEDURE_STALE', 'PROCEDURE_RESULT_GONE', 'PROCEDURE_RESULT_INVALID']);
    expect(procedureGoneCodes).not.toContain('PROCEDURE_ALREADY_SAVED');
  });
  it('words the refusals in both languages', () => {
    for (const code of ['PROCEDURE_STALE', 'PROCEDURE_RESULT_GONE', 'PROCEDURE_RESULT_INVALID', 'PROCEDURE_ALREADY_SAVED'] as const) {
      expect(en.kernelErrors.codes[code]).toBeTruthy();
      expect(viMessages.kernelErrors.codes[code]).toBeTruthy();
    }
    expect(viMessages.kernelErrors.codes.PROCEDURE_STALE).toContain('Hãy nhờ Vy viết lại');
  });
});

describe('no proposal', () => {
  it('says there is no procedure when Vy found none, and that the checks refused every step when they did, in both languages', () => {
    const empty = answer({ runId: null, proposal: null, reason: 'empty' });
    expect(result(empty)).toContain('data-testid="procedure-empty"');
    expect(result(empty)).toContain('Vy không thấy quy trình nào');
    expect(result(empty, {}, 'en')).toContain('Vy did not find a procedure');
    const refused = answer({ runId: null, proposal: null, reason: 'refused', dropped: 3 });
    expect(result(refused)).toContain('data-testid="procedure-refused"');
    expect(result(refused)).toContain('không qua được các bước kiểm tra nên chưa có đề xuất nào');
    expect(result(refused)).toContain('Đã bỏ 3 bước');
    expect(result(refused, {}, 'en')).toContain('did not pass the checks, so there is no proposal');
    // With no proposal there is nothing to save.
    expect(result(refused)).not.toContain('data-testid="procedure-save"');
    expect(result(empty)).not.toContain('data-testid="procedure-save"');
  });

  it('words a failure by its fixed code, and any other code in general words', () => {
    const failed = (errorCode: string) => answer({ runId: null, proposal: null, reason: 'failed', errorCode });
    expect(result(failed('AI_BUDGET_EXHAUSTED'))).toContain('Ngân sách AI');
    expect(result(failed('AI_BUDGET_EXHAUSTED'), {}, 'en')).toContain('The AI budget for this period is used up.');
    expect(result(failed('SOMETHING_ELSE'), {}, 'en')).toContain('Try again in a few minutes');
    expect(result(failed('PROCEDURE_TIMEOUT'))).toContain('Mất quá nhiều thời gian.');
    // A model answer that could not be read is told as such, not as "no procedure in this meeting" (#7383).
    expect(result(failed('PROCEDURE_UNPARSABLE'))).toContain('không đọc được');
    expect(result(failed('PROCEDURE_UNPARSABLE'))).not.toContain(viMessages.meetings.procedure.empty);
    expect(result(failed('PROCEDURE_UNPARSABLE'), {}, 'en')).toContain('could not be read');
    expect(procedureRunCodeOf('PROCEDURE_UNPARSABLE')).toBe('PROCEDURE_UNPARSABLE');
    expect(procedureRunCodeOf(null)).toBe('default');
    expect(procedureRunCodeOf('PROCEDURE_TIMEOUT')).toBe('PROCEDURE_TIMEOUT');
  });

  it('says so when the steps are not in the order of the transcript lines they cite, and says nothing when they are (#7383)', () => {
    expect(procedureOutOfTalkOrder([{ cites: [10] }, { cites: [20, 3725] }])).toBe(false);
    expect(procedureOutOfTalkOrder([{ cites: [300] }, { cites: [10] }])).toBe(true);
    // The earliest cited line of each step is what is compared; equal is in order.
    expect(procedureOutOfTalkOrder([{ cites: [50, 10] }, { cites: [10, 90] }])).toBe(false);
    expect(procedureOutOfTalkOrder([{ cites: [5] }])).toBe(false);
    expect(procedureOutOfTalkOrder([])).toBe(false);
    // A step with no cite has nothing to compare and is never out of order.
    expect(procedureOutOfTalkOrder([{ cites: [30] }, { cites: [] }])).toBe(false);
    expect(procedureOutOfTalkOrder([{ cites: [] }, { cites: [5] }])).toBe(false);
    const inOrder = result(answer());
    expect(inOrder).not.toContain('data-testid="procedure-order"');
    const swapped = answer({ proposal: { ...PROPOSAL, steps: [{ text: 'Gửi bảng giá.', who: null, cites: [300] }, { text: 'Chờ khách xác nhận.', who: null, cites: [10] }] } });
    expect(result(swapped)).toContain('data-testid="procedure-order"');
    expect(result(swapped)).toContain('không nhất thiết theo thứ tự');
    expect(result(swapped, {}, 'en')).toContain('not necessarily in the order of the talk');
  });
});
