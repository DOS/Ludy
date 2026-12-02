// SPDX-License-Identifier: AGPL-3.0-only
// The two generic queue commands refuse a caller-named source that starts with `meetings.` (#5798): the morning briefing's render-time context takes a mail row with source `meetings.morning` and a member as proof
// that the mail is that member's briefing, so only the Meetings commands may write one. The input schemas are checked here, without a database.
import { describe, expect, it } from 'vitest';
import { queueContactMail, queueMemberMail } from '@ludy/kernel';

const payload = { lang: 'vi' };
const uuid = '0190c0de-0000-7000-8000-000000000001';
// Spellings of the reserved source that a looser check could let through: they are all turned away today by the source pattern (lower case, dotted words, nothing around them), so a
// change to that pattern that accepts one of them must also refuse it as reserved.
const SPELLINGS = ['Meetings.morning', 'MEETINGS.MORNING', ' meetings.morning', 'meetings.morning ', 'meetings.morning\n', 'meetings\u200b.morning', 'meetings\u00a0.morning', 'meetings..morning', '.meetings.morning'];

describe('kernel.mail.contact.queue input (#5798)', () => {
  const base = { templateKey: 'finance.missing_invoices', subject: 'Nhắc hóa đơn', payload };

  it('refuses the Meetings mail sources, whatever follows the prefix', () => {
    for (const source of ['meetings.morning', 'meetings.weekly', 'meetings.followup', 'meetings.tracker_alert']) {
      expect(queueContactMail.input.safeParse({ ...base, source, sourceId: uuid }).success).toBe(false);
    }
  });

  it('refuses the spellings of the reserved source the pattern turns away today', () => {
    for (const source of SPELLINGS) {
      expect(queueContactMail.input.safeParse({ ...base, source, sourceId: uuid }).success, JSON.stringify(source)).toBe(false);
    }
  });

  it('keeps the sources of the other modules, and a source that only contains the word', () => {
    for (const source of ['finance.missing_invoices', 'projects.weekly_status', 'crm.meetings.reminder']) {
      expect(queueContactMail.input.safeParse({ ...base, source }).success).toBe(true);
    }
  });
});

describe('kernel.mail.members.queue input (#5798)', () => {
  const base = { userIds: [uuid], templateKey: 'projects.weekly_status', subject: 'Tình hình dự án', payload };

  it('refuses meetings.morning with a member as the record, the forged briefing row', () => {
    expect(queueMemberMail.input.safeParse({ ...base, source: 'meetings.morning', sourceId: uuid }).success).toBe(false);
    expect(queueMemberMail.input.safeParse({ ...base, source: 'meetings.weekly' }).success).toBe(false);
  });

  it('refuses the spellings of the reserved source the pattern turns away today', () => {
    for (const source of SPELLINGS) {
      expect(queueMemberMail.input.safeParse({ ...base, source, sourceId: uuid }).success, JSON.stringify(source)).toBe(false);
    }
  });

  it('keeps the sources of the other modules', () => {
    expect(queueMemberMail.input.safeParse({ ...base, source: 'projects.weekly_status', sourceId: uuid }).success).toBe(true);
  });
});
