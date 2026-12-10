// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 63b (#7985): 3-stage reminder classification, precedence, VI/EN templates, and mail rendering.
import { describe, expect, it } from 'vitest';
import {
  allocateReceivable,
  dueTodayOf,
  invoicesForStage,
  preDueOf,
  stageOf,
  templateWords,
} from '../src/domain/payment-reminder.ts';
import { renderPaymentReminderMail } from '../src/payment-reminder-mail.ts';

describe('3-stage smart payment reminders (#7985)', () => {
  const today = '2026-06-15';

  it('classifies pre_due_3d, due, and overdue with strict precedence overdue > due > pre_due_3d', () => {
    const preDueOnly = allocateReceivable(
      [{ id: '1', series: '1C26TAA', number: '001', date: '2026-05-18', total: '1000000', currency: 'VND' }],
      '1000000',
      today,
      30,
    );
    // Due 2026-06-17 -> daysOverdue = -2 -> pre_due_3d.
    expect(preDueOnly.open[0]?.daysOverdue).toBe(-2);
    expect(stageOf(preDueOnly)).toBe('pre_due_3d');
    expect(preDueOf(preDueOnly).length).toBe(1);
    expect(invoicesForStage(preDueOnly, 'pre_due_3d').map((i) => i.id)).toEqual(['1']);

    // Respects enablePreDue = false and custom preDueDays window.
    expect(stageOf(preDueOnly, { enablePreDue: false })).toBeNull();
    expect(stageOf(preDueOnly, { preDueDays: 1 })).toBeNull();
    expect(stageOf(preDueOnly, { preDueDays: 2 })).toBe('pre_due_3d');

    const dueToday = allocateReceivable(
      [
        { id: '1', series: '1C26TAA', number: '001', date: '2026-05-16', total: '1000000', currency: 'VND' },
        { id: '2', series: '1C26TAA', number: '002', date: '2026-05-18', total: '500000', currency: 'VND' },
      ],
      '1500000',
      today,
      30,
    );
    // Invoice 1 due today (daysOverdue = 0), invoice 2 due in 2 days -> due wins over pre_due_3d.
    expect(stageOf(dueToday)).toBe('due');
    expect(dueTodayOf(dueToday).map((i) => i.id)).toEqual(['1']);
    expect(stageOf(dueToday, { enableDueDay: false })).toBe('pre_due_3d');

    const mixedOverdue = allocateReceivable(
      [
        { id: '1', series: '1C26TAA', number: '001', date: '2026-05-10', total: '1000000', currency: 'VND' },
        { id: '2', series: '1C26TAA', number: '002', date: '2026-05-16', total: '500000', currency: 'VND' },
      ],
      '1500000',
      today,
      30,
    );
    // Overdue never masked by due-today or pre-due invoices.
    expect(stageOf(mixedOverdue)).toBe('overdue');
    expect(invoicesForStage(mixedOverdue, 'overdue').map((i) => i.id)).toEqual(['1']);
  });

  it('produces clean VI and EN templateWords for pre_due_3d and due with zero digits or em dashes', () => {
    for (const stage of ['pre_due_3d', 'due', 'overdue'] as const) {
      for (const lang of ['vi', 'en'] as const) {
        const words = templateWords({ stage, level: stage === 'overdue' ? 1 : null, lang, customer: 'Minh Anh', org: 'Công ty Ánh Dương' });
        expect(words.subject.length).toBeGreaterThan(5);
        expect(words.lead).not.toMatch(/[\u2014\u2013]/);
        expect(words.closing).not.toMatch(/[\u2014\u2013]/);
        expect(words.lead).not.toMatch(/\d/);
        expect(words.closing).not.toMatch(/\d/);
      }
    }
  });

  it('renders pre_due_3d and due emails with stage-appropriate status labels', () => {
    const renderedPreDue = renderPaymentReminderMail(
      {
        lang: 'vi',
        stage: 'pre_due_3d',
        level: null,
        org: 'Công ty Ánh Dương',
        greeting: 'Kính gửi Quý khách Minh Anh,',
        lead: 'Xin gửi lời nhắc nhẹ hóa đơn sắp đến hạn.',
        closing: 'Trân trọng cảm ơn Quý khách.',
        invoices: [
          { series: '1C26TAA', number: '0000123', date: '2026-05-18', dueDate: '2026-06-17', daysOverdue: -2, amountDue: '1000000', currency: 'VND' },
        ],
        count: 1,
        total: '1000000',
        currency: 'VND',
        payTo: null,
      },
      { replyTo: null },
    );
    expect(renderedPreDue.text).toContain('Còn 2 ngày');
    expect(renderedPreDue.html).toContain('Tình trạng');

    const renderedDue = renderPaymentReminderMail(
      {
        lang: 'en',
        stage: 'due',
        level: null,
        org: 'Acme Co',
        greeting: 'Dear Customer,',
        lead: 'Your invoice is due today.',
        closing: 'Thank you.',
        invoices: [
          { series: '1C26TAA', number: '0000124', date: '2026-05-16', dueDate: '2026-06-15', daysOverdue: 0, amountDue: '2000000', currency: 'VND' },
        ],
        count: 1,
        total: '2000000',
        currency: 'VND',
        payTo: null,
      },
      { replyTo: null },
    );
    expect(renderedDue.text).toContain('Due today');
    expect(renderedDue.html).toContain('Status');
  });
});
