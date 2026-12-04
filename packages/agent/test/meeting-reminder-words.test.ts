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
    // A form of address after a comma, "Quý khách" and an English answer (the English "I", a second sentence) are not names.
    expect(none('Dạ, Anh/chị ơi, em nhắn nhắc nhẹ ạ.', 'Cảm ơn Quý khách nhiều.')).toMatchObject({ kind: 'words' });
    expect(none('Hello, I hope you are well.', "Please let us know when it is done. I'm grateful. Thank you.")).toMatchObject({ kind: 'words' });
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
      ['LINK', 'Chào anh/chị, nhắn lienhe@example.com nhé.', 'Cảm ơn anh/chị.', 'an address in the greeting'],
      ['NAME', 'Chào anh Lan.', 'Cảm ơn anh/chị.', 'a name in the greeting'],
      ['FIGURES', 'Chào anh/chị, việc \u216B ạ.', 'Cảm ơn anh/chị.', 'a Roman numeral, a number before the fold and letters after it'],
      ['FIGURES', 'Chào anh/chị, việc \uFF11\uFF12 ạ.', 'Cảm ơn anh/chị.', 'full-width digits'],
      ['LINK', 'Chào anh/chị.', 'Vào congty\u3002vn nhé.', 'a domain with an ideographic full stop'],
      ['LINK', 'Chào anh/chị.', 'Vào congty . vn nhé.', 'a domain with a dot between spaces'],
      ['LINK', 'Chào anh/chị.', 'Vào congty chấm vn nhé.', 'a domain with the dot said in Vietnamese'],
      ['LINK', 'Chào anh/chị.', 'Vào congty dot vn nhé.', 'a domain with the dot said in English'],
      ['NAME', 'Chào anh/chị.', 'Cảm ơn:Lan nhé.', 'a name after a colon with no space'],
      ['NAME', 'Chào anh,Lan ơi.', 'Cảm ơn anh/chị.', 'a name after a comma with no space'],
      ['NAME', 'Chào anh/chị, Ludy nhắc nhẹ ạ.', 'Cảm ơn anh/chị.', 'the product name, which the message does not need'],
      ['NAME', 'Chào anh/chị.', 'Cảm ơn Quý Lan.', 'Quý of a name, not of Quý khách'],
      ['NAME', 'Chào anh/chị.', 'Làm GẤP giúp em nhé.', 'a shouted word'],
      ['NAME', 'Hello Mr Smith,', 'Thank you.', 'a name in an English greeting'],
      ['LINES', 'Chào anh/chị \u202E', 'Cảm ơn anh/chị.', 'a right-to-left override'],
      ['LINES', 'Chào anh/chị.', 'Cảm ơn anh/chị.\u200F', 'a right-to-left mark'],
      ['SCRIPT', 'Chào anh/chị.', 'مرحبا شكرا', 'a closing in Arabic'],
      ['SCRIPT', 'שלום anh/chị.', 'Cảm ơn anh/chị.', 'a Hebrew word in the greeting'],
      ['NAME', 'Chào anh/chị.', 'Cảm ơn anh Hùng nhiều.', 'a name in the closing'],
    ];
    for (const [code, lead, closing, why] of cases) expect(none(lead, closing), why).toEqual({ kind: 'none', code });
    expect(none('Chào anh/chị ' + 'x '.repeat(MEETING_REMINDER_GREETING_MAX), 'Cảm ơn anh/chị.')).toEqual({ kind: 'none', code: 'TOO_LONG' });
    expect(none('Chào anh/chị.', 'Cảm ơn anh/chị ' + 'x '.repeat(MEETING_REMINDER_CLOSING_MAX))).toEqual({ kind: 'none', code: 'TOO_LONG' });
    // A name after a full stop with no space is refused (as a name, or earlier as an address: either way no words).
    expect(none('Chào anh/chị.Lan ơi,', 'Cảm ơn anh/chị.').kind).toBe('none');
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
