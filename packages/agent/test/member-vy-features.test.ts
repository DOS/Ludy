// SPDX-License-Identifier: AGPL-3.0-only
// The member-Vy feature table of packages/agent (pure data) is the one the kernel's commands check; apps/kernel/test/member-vy-features.test.ts
// pins the same literal on the kernel's side (ADR-0049, issue #2782).
import { describe, expect, it } from 'vitest';
import { MEMBER_VY_FEATURE_TABLE } from '../src/member-vy/features.ts';

describe('member-Vy features (agent side)', () => {
  it('are the table both sides pin', () => {
    expect(MEMBER_VY_FEATURE_TABLE).toEqual({
      'notes.summary': { module: 'notes', expiryMinutes: 30 },
      'notes.todo_suggest': { module: 'notes', expiryMinutes: 30 },
      'notes.todo_plan': { module: 'notes', expiryMinutes: 30 },
      'notes.organize': { module: 'notes', expiryMinutes: 30 },
      'meetings.transcribe': { module: 'meetings', expiryMinutes: 240, systemStartable: true, allowUserStart: true, countsOnly: false },
      'meetings.summary': { module: 'meetings', expiryMinutes: 30, systemStartable: true, allowUserStart: true, countsOnly: false },
      'meetings.live_notes': { module: 'meetings', expiryMinutes: 30 },
      'meetings.live_summary': { module: 'meetings', expiryMinutes: 30 },
      'meetings.translate': { module: 'meetings', expiryMinutes: 30 },
      'meetings.ask': { module: 'meetings', expiryMinutes: 30 },
      'meetings.brief': { module: 'meetings', expiryMinutes: 30 },
      'meetings.brief_daily': { module: 'meetings', expiryMinutes: 30, systemStartable: true, allowUserStart: false, countsOnly: true },
      'meetings.chapters': { module: 'meetings', expiryMinutes: 30 },
      'meetings.title': { module: 'meetings', expiryMinutes: 30 },
      'meetings.commitments': { module: 'meetings', expiryMinutes: 30 },
      'meetings.template_suggest': { module: 'meetings', expiryMinutes: 30 },
      'meetings.open_points': { module: 'meetings', expiryMinutes: 30 },
      'meetings.decision_conflict': { module: 'meetings', expiryMinutes: 30 },
      'meetings.pay_promise': { module: 'meetings', expiryMinutes: 30 },
      'meetings.procedure': { module: 'meetings', expiryMinutes: 30 },
      'meetings.catch_up': { module: 'meetings', expiryMinutes: 30 },
      'meetings.chat_recap': { module: 'meetings', expiryMinutes: 30 },
      'meetings.share_check': { module: 'meetings', expiryMinutes: 30 },
      'meetings.notes_minutes': { module: 'meetings', expiryMinutes: 30 },
      'meetings.sales_insight': { module: 'meetings', expiryMinutes: 30 },
      'meetings.label_suggest': { module: 'meetings', expiryMinutes: 30 },
      'meetings.followup_note': { module: 'meetings', expiryMinutes: 30 },
      'meetings.followup_reply': { module: 'meetings', expiryMinutes: 30 },
      'meetings.quote_check': { module: 'meetings', expiryMinutes: 30 },
      'meetings.deal_update': { module: 'meetings', expiryMinutes: 30 },
      'meetings.digest': { module: 'meetings', expiryMinutes: 30 },
      'meetings.open_focus': { module: 'meetings', expiryMinutes: 30 },
      'meetings.customer_voice': { module: 'meetings', expiryMinutes: 30 },
      'meetings.project_status': { module: 'meetings', expiryMinutes: 30 },
      'meetings.assignee': { module: 'meetings', expiryMinutes: 30 },
      'meetings.adherence': { module: 'meetings', expiryMinutes: 30 },
      'meetings.word_lookalikes': { module: 'meetings', expiryMinutes: 30 },
      'meetings.speaker_guess': { module: 'meetings', expiryMinutes: 30 },
      'projects.tasks_from_note': { module: 'projects', expiryMinutes: 30 },
      'projects.tasks_from_source': { module: 'projects', expiryMinutes: 30 },
      'projects.kickoff_from_note': { module: 'projects', expiryMinutes: 30 },
      'vy.routine_run': { module: 'kernel', expiryMinutes: 30, systemStartable: true, allowUserStart: false, countsOnly: true },
      'mail.triage_and_extract': { module: 'mail', expiryMinutes: 30, systemStartable: true, allowUserStart: false, countsOnly: true },
    });
  });
});
