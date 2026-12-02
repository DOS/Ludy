// SPDX-License-Identifier: AGPL-3.0-only
// The meetings coworker's wording of a reminder for an overdue action item (#6055 step 2): what the model is told (the language and how late the work is as a coarse bucket, never a count, a title, a
// name or any text of the business) and what is kept of its answer. A fake model that states a figure, a link, an address, a name, a brace or a line break gets no words at all.
import { describe, expect, it } from 'vitest';
import {
  InboxReader,
  MEETING_REMINDER_CLOSING_MAX,
  MEETING_REMINDER_GREETING_MAX,
  checkMeetingReminderWords,
  meetingReminderInstructions,
  meetingReminderPrompt,
  type MeetingReminderGenerator,
} from '../src/index.ts';

const CONFIG = { baseURL: 'http://localhost:1/v1', apiKey: null, model: 'test' };
const GOOD = { lead: 'Chào anh/chị, em nhắn nhắc nhẹ về công việc ạ.', closing: 'Anh/chị cho bên em biết khi nào xong nhé, cảm ơn anh/chị.' };

function readerSaying(output: { lead: string; closing: string } | null) {
  const asked: Array<Parameters<MeetingReminderGenerator>[0]> = [];
  const meetingReminder: MeetingReminderGenerator = async (args) => {
    asked.push(args);
    return { output, usage: { inputTokens: 40, outputTokens: 20 } };
  };
  return { asked, reader: new InboxReader(CONFIG, { meetingReminder }) };
}

describe('what the model is told', () => {
  it('has the language and the coarse lateness, and no text of the business', () => {
    const system = meetingReminderInstructions({ language: 'vi', late: 'week' });
    expect(system).toContain('Vietnamese');
    expect(meetingReminderInstructions({ language: 'en', late: 'week' })).toContain('English');
    expect(system).toContain('you are told none of it');
    expect(system).toContain('never write any digit');
    expect(meetingReminderPrompt({ language: 'vi', late: 'days' })).toContain('a few days late');
    expect(meetingReminderPrompt({ language: 'vi', late: 'week' })).toContain('about a week late');
    expect(meetingReminderPrompt({ language: 'vi', late: 'weeks' })).toContain('several weeks late');
    // Never a figure: the prompt of every bucket has no digit.
    for (const late of ['days', 'week', 'weeks'] as const) expect(meetingReminderPrompt({ language: 'vi', late })).not.toMatch(/\d/u);
  });

  it('asks the model once, with the system text and the prompt, and reports the tokens', async () => {
    const { asked, reader } = readerSaying(GOOD);
    const used: Array<{ inputTokens: number; outputTokens: number }> = [];
    const result = await reader.meetingReminderWords({ language: 'vi', late: 'weeks' }, (usage) => used.push(usage));
    expect(result).toEqual({ kind: 'words', words: { greeting: GOOD.lead, closing: GOOD.closing } });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.prompt).toContain('several weeks late');
    expect(used).toEqual([{ inputTokens: 40, outputTokens: 20 }]);
  });
});

describe('what is kept of the answer', () => {
  const none = (lead: string, closing: string) => checkMeetingReminderWords({ lead, closing });

  it('keeps two plain lines', () => {
    expect(none(GOOD.lead, GOOD.closing)).toEqual({ kind: 'words', words: { greeting: GOOD.lead, closing: GOOD.closing } });
    expect(none('  Em chào anh/chị ạ.  ', 'Cảm ơn anh/chị.')).toEqual({ kind: 'words', words: { greeting: 'Em chào anh/chị ạ.', closing: 'Cảm ơn anh/chị.' } });
  });

  it('refuses the whole answer, each rule on its own, in the greeting and in the closing', () => {
    const cases: Array<[string, string, string, string]> = [
      ['EMPTY', '', 'Cảm ơn anh/chị.', 'an empty greeting'],
      ['EMPTY', 'Chào anh/chị.', '   ', 'an empty closing'],
      ['LINES', 'Chào anh/chị.\nEm nhắc việc.', 'Cảm ơn anh/chị.', 'a line break in the greeting'],
      ['LINES', 'Chào anh/chị.', 'Cảm ơn anh/chị.​', 'a hidden character in the closing'],
      ['BRACE', 'Chào anh/chị {tên},', 'Cảm ơn anh/chị.', 'the placeholder of the reply box'],
      ['BRACE', 'Chào anh/chị.', 'Cảm ơn {name}.', 'a brace in the closing'],
      ['BRACE', 'Chào anh/chị ｛tên｝,', 'Cảm ơn anh/chị.', 'a full-width brace in the greeting'],
      ['EMOJI', 'Chào anh/chị 🙏,', 'Cảm ơn anh/chị.', 'an emoji in the greeting'],
      ['EMOJI', 'Chào anh/chị.', 'Cảm ơn anh/chị \u2764\uFE0F.', 'a pictograph with a variation selector in the closing'],
      ['FIGURES', 'Chào anh/chị, việc trễ 3 ngày rồi.', 'Cảm ơn anh/chị.', 'a figure in the greeting'],
      ['FIGURES', 'Chào anh/chị.', 'Việc này trễ hai mươi ngày rồi.', 'a number said in words'],
      ['LINK', 'Chào anh/chị.', 'Xem thêm tại www.congty.vn nhé.', 'a link in the closing'],
      ['LINK', 'Chào anh/chị, nhắn ten@example.com nhé.', 'Cảm ơn anh/chị.', 'an address in the greeting'],
      ['NAME', 'Chào anh Lan.', 'Cảm ơn anh/chị.', 'a name in the greeting'],
      ['NAME', 'Chào anh/chị.', 'Cảm ơn anh Hùng nhiều.', 'a name in the closing'],
    ];
    for (const [code, lead, closing, why] of cases) expect(none(lead, closing), why).toEqual({ kind: 'none', code });
    expect(none('Chào anh/chị ' + 'x '.repeat(MEETING_REMINDER_GREETING_MAX), 'Cảm ơn anh/chị.')).toEqual({ kind: 'none', code: 'TOO_LONG' });
    expect(none('Chào anh/chị.', 'Cảm ơn anh/chị ' + 'x '.repeat(MEETING_REMINDER_CLOSING_MAX))).toEqual({ kind: 'none', code: 'TOO_LONG' });
    expect(checkMeetingReminderWords(null)).toEqual({ kind: 'none', code: 'EMPTY' });
    expect(checkMeetingReminderWords({})).toEqual({ kind: 'none', code: 'EMPTY' });
  });

  it('gives no words at all when the fake model breaks a rule, through the reader', async () => {
    for (const output of [{ lead: 'Chào anh/chị, hạn 31/12.', closing: 'Cảm ơn.' }, { lead: 'Chào anh/chị.', closing: 'Xem https://x.example/pay.' }, null]) {
      const { reader } = readerSaying(output);
      expect((await reader.meetingReminderWords({ language: 'vi', late: 'days' })).kind).toBe('none');
    }
  });
});
