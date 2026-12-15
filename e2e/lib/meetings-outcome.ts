// SPDX-License-Identifier: AGPL-3.0-only
// A result row of a meeting and its action items, stored straight into the database for the specs that read what a reader sees of the PUBLISHED minutes and never of a draft (#8908). The items come in the order
// given (their times in the meeting rise by one second each, which is the order the readers list them in); an item may carry a parsed due date. Every statement runs as the database superuser (e2e/lib/db.ts).
import { exec } from './db.ts';

export interface OutcomeItem {
  title: string;
  who: string;
  // The words said for the date ("thứ sáu"), as the minutes show them.
  when: string;
  // The date worked out of them (YYYY-MM-DD), when a spec needs one.
  whenDate?: string;
}

/** A result row of a stage (a summary and decisions) and its action items of the same stage. */
export function storeOutcome(meetingId: string, stage: 'draft' | 'published', decisions: readonly string[], items: readonly OutcomeItem[], summary = 'Tóm tắt cuộc họp'): void {
  exec(
    `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage)
     SELECT m.org_id, m.id, :'summary', :'decisions'::jsonb, 'manual', :'stage' FROM ludy_meetings.meeting m WHERE m.id = :'id'::uuid`,
    { id: meetingId, decisions: JSON.stringify(decisions), stage, summary },
  );
  if (items.length === 0) return;
  exec(
    `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, when_parsed, stage, status, tainted, transcript_seconds)
     SELECT m.org_id, gen_random_uuid(), m.id, v.title, v.who, NULL, v.when_text, nullif(v.when_date, '')::date, :'stage', 'suggested', false, v.seconds
       FROM ludy_meetings.meeting m,
            jsonb_to_recordset(:'items'::jsonb) AS v(title text, who text, when_text text, when_date text, seconds int)
      WHERE m.id = :'id'::uuid`,
    { id: meetingId, stage, items: JSON.stringify(items.map((i, n) => ({ title: i.title, who: i.who, when_text: i.when, when_date: i.whenDate ?? '', seconds: 10 + n }))) },
  );
}
