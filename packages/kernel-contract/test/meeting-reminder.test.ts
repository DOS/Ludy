// SPDX-License-Identifier: AGPL-3.0-only
// The text "Soạn nhắc việc" puts in a customer's reply box (Meetings #6055): one item's title and due day and fixed words, nothing else; no braces; never cut; and the shapes of the overdue read.
import { describe, expect, it } from 'vitest';
import {
  CONVERSATION_PROVIDER_RULES,
  MEETING_REMINDER_DRAFT_MAX,
  REMINDER_CLOSING_MAX,
  REMINDER_GREETING_MAX,
  REMINDER_ITEMS_MAX,
  REMINDER_WORDS_AI_STATES,
  buildMeetingReminderDraft,
  hasNamePlaceholder,
  reminderLateOf,
  zReminderOverdueItems,
  zReminderWordsAsk,
  zReminderWording,
  type MeetingReminderInput,
} from '../src/index.ts';

const labels = {
  greeting: 'Chào anh/chị,',
  line: (title: string, due: string) => `Bên em xin nhắc việc "${title}", hạn ${due}, vẫn chưa xong.`,
  closing: 'Anh/chị cho bên em biết khi nào xong nhé.',
};
const base: MeetingReminderInput = { title: 'Gửi báo giá đợt hai', dueOn: '2026-12-01', labels };

describe('buildMeetingReminderDraft', () => {
  it('takes its limit from the Zalo rule of the conversation core', () => {
    expect(CONVERSATION_PROVIDER_RULES.zalo_oa).toBeDefined();
    expect(MEETING_REMINDER_DRAFT_MAX).toBe(CONVERSATION_PROVIDER_RULES.zalo_oa?.replyMax);
  });

  it('writes the fixed words around one title and one due day, written day/month/year', () => {
    const draft = buildMeetingReminderDraft(base);
    expect(draft.ok).toBe(true);
    expect(draft.text).toBe('Chào anh/chị,\n\nBên em xin nhắc việc "Gửi báo giá đợt hai", hạn 01/12/2026, vẫn chưa xong.\n\nAnh/chị cho bên em biết khi nào xong nhé.');
    expect(draft.length).toBe(draft.text.length);
    expect(draft.fits).toBe(true);
  });

  it('has no field for anything but the item: the input type names a title, a day, the words and a limit', () => {
    // A caller that adds a summary, a transcript, another item or an owner is refused by the type; at run time such a key changes nothing.
    const extra = { ...base, summary: 'NỘI BỘ', transcript: 'NỘI BỘ', owner: 'Chị Lan', items: ['NỘI BỘ'] } as unknown as MeetingReminderInput;
    expect(buildMeetingReminderDraft(extra).text).not.toContain('NỘI BỘ');
    expect(buildMeetingReminderDraft(extra).text).not.toContain('Chị Lan');
  });

  it('keeps the title to one clean line: control and invisible characters and braces are gone', () => {
    const draft = buildMeetingReminderDraft({ ...base, title: '  Gửi\nbáo\tgiá​ {name}\u0007 xong  ' });
    expect(draft.ok).toBe(true);
    expect(draft.text).toContain('"Gửi báo giá name xong"');
    for (const ch of ['{', '}', String.fromCharCode(0x200b), String.fromCharCode(7)]) expect(draft.text.includes(ch), JSON.stringify(ch)).toBe(false);
    expect(hasNamePlaceholder(draft.text)).toBe(false);
  });

  it('writes nothing for an empty title or anything that is not a day', () => {
    for (const dueOn of ['', 'hôm qua', '2026-13-01', '2026-02-30', '2026-12-1', '01/12/2026']) expect(buildMeetingReminderDraft({ ...base, dueOn }), dueOn).toMatchObject({ text: '', ok: false });
    expect(buildMeetingReminderDraft({ ...base, title: ' ​ ' })).toMatchObject({ text: '', ok: false });
  });

  it('never cuts a text over the limit: it says it does not fit', () => {
    const long = 'x'.repeat(300);
    const over = buildMeetingReminderDraft({ ...base, title: long, max: 120 });
    expect(over.ok).toBe(true);
    expect(over.fits).toBe(false);
    expect(over.text).toContain(long);
    expect(over.length).toBeGreaterThan(120);
  });

  it('cannot write the contact-name placeholder even through a fixed word', () => {
    const risky = buildMeetingReminderDraft({ ...base, labels: { ...labels, closing: 'Cảm ơn {{name}}' } });
    // The braces are gone from every block, so no label can write the placeholder the send command refuses.
    expect(hasNamePlaceholder(risky.text)).toBe(false);
  });
});

describe('the overdue read shapes', () => {
  const id = '0197a3c0-1111-7000-8000-000000000001';
  it('takes a meeting id and returns items with a title and a due day', () => {
    expect(zReminderOverdueItems.safeParse({ meetingId: id, items: [{ itemId: id, title: 'Gửi báo giá', dueOn: '2026-12-01' }] }).success).toBe(true);
    expect(zReminderOverdueItems.safeParse({ meetingId: id, items: [{ itemId: id, title: '', dueOn: '2026-12-01' }] }).success).toBe(false);
    expect(zReminderOverdueItems.safeParse({ meetingId: id, items: [{ itemId: id, title: 'x', dueOn: '01/12/2026' }] }).success).toBe(false);
    expect(zReminderOverdueItems.safeParse({ meetingId: id, items: [{ itemId: id, title: 'x', dueOn: '2026-12-01', who: 'Lan' }] }).success).toBe(false);
    expect(zReminderOverdueItems.safeParse({ meetingId: id, items: Array.from({ length: REMINDER_ITEMS_MAX + 1 }, () => ({ itemId: id, title: 'x', dueOn: '2026-12-01' })) }).success).toBe(false);
  });
});

describe('the words of the reminder (#6055 step 2)', () => {
  it('buckets how late the work is, so the model is never given a figure', () => {
    expect([0, 1, 3].map(reminderLateOf)).toEqual(['days', 'days', 'days']);
    expect([4, 10].map(reminderLateOf)).toEqual(['week', 'week']);
    expect([11, 60].map(reminderLateOf)).toEqual(['weeks', 'weeks']);
  });

  it('asks with the bucket and the language and nothing else', () => {
    expect(zReminderWordsAsk.safeParse({ late: 'days', language: 'vi' }).success).toBe(true);
    for (const extra of [{ days: 5 }, { title: 'Gửi báo giá' }, { name: 'Lan' }, { late: '5' }, { language: 'fr' }]) {
      expect(zReminderWordsAsk.safeParse({ late: 'days', language: 'vi', ...extra }).success).toBe(false);
    }
    expect(zReminderWordsAsk.safeParse({ late: 'days' }).success).toBe(false);
  });

  it('answers with two bounded lines or a fixed state with no words', () => {
    expect(REMINDER_WORDS_AI_STATES).toEqual(['used', 'off', 'busy', 'budget', 'failed']);
    expect(zReminderWording.safeParse({ ai: 'used', words: { greeting: 'Chào anh/chị.', closing: 'Cảm ơn anh/chị.' } }).success).toBe(true);
    expect(zReminderWording.safeParse({ ai: 'off', words: null }).success).toBe(true);
    expect(zReminderWording.safeParse({ ai: 'used', words: { greeting: 'x'.repeat(REMINDER_GREETING_MAX + 1), closing: 'ok' } }).success).toBe(false);
    expect(zReminderWording.safeParse({ ai: 'used', words: { greeting: 'ok', closing: 'x'.repeat(REMINDER_CLOSING_MAX + 1) } }).success).toBe(false);
    expect(zReminderWording.safeParse({ ai: 'used', words: { greeting: '', closing: 'ok' } }).success).toBe(false);
    // The bound is in code points, as the checks count: the full number of astral characters fits, one more does not.
    expect(zReminderWording.safeParse({ ai: 'used', words: { greeting: '𠀀'.repeat(REMINDER_GREETING_MAX), closing: 'ok' } }).success).toBe(true);
    expect(zReminderWording.safeParse({ ai: 'used', words: { greeting: '𠀀'.repeat(REMINDER_GREETING_MAX + 1), closing: 'ok' } }).success).toBe(false);
    expect(zReminderWording.safeParse({ ai: 'used', words: { greeting: 'a', closing: 'b', title: 'x' } }).success).toBe(false);
    expect(zReminderWording.safeParse({ ai: 'maybe', words: null }).success).toBe(false);
    // Words come with `used` and only with it, in either direction.
    const lines = { greeting: 'Chào anh/chị.', closing: 'Cảm ơn anh/chị.' };
    for (const ai of ['off', 'busy', 'budget', 'failed'] as const) expect(zReminderWording.safeParse({ ai, words: lines }).success, `words with ${ai}`).toBe(false);
    expect(zReminderWording.safeParse({ ai: 'used', words: null }).success).toBe(false);
  });
});
