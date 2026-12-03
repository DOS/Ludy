// SPDX-License-Identifier: AGPL-3.0-only
// First-use read-only sample meeting dismissal state (#6178): per member, write-once, no AI call.
// The sample meeting content itself lives in static code (@ludy/kernel-contract), so zero rows exist in ludy_meetings.meeting,
// transcript_segment, meeting_result, action_item, ai_run, org_usage, notification, search, org export, or MCP results.
import {
  zMeetingSampleDismissInput,
  zMeetingSampleDismissResult,
  zMeetingSampleStatus,
  zMeetingSampleStatusInput,
  type MeetingSampleDismissResult,
  type MeetingSampleStatus,
} from '@ludy/kernel-contract';
import { defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { ROLES, userOf } from './transcript.ts';

export const meetingSampleStatus = defineQuery({
  name: 'meetings.sample.status',
  input: zMeetingSampleStatusInput,
  access: ROLES,
  handler: async (ctx): Promise<MeetingSampleStatus> => {
    const userId = userOf(ctx.actor);
    const row = await ctx.trx
      .selectFrom('ludy_meetings.sample_dismissal')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .executeTakeFirst();
    return zMeetingSampleStatus.parse({ dismissed: row !== undefined });
  },
});

export const meetingSampleDismiss = defineCommand({
  name: 'meetings.sample.dismiss',
  input: zMeetingSampleDismissInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx): Promise<MeetingSampleDismissResult> => {
    const userId = userOf(ctx.actor);
    await ctx.trx
      .insertInto('ludy_meetings.sample_dismissal')
      .values({ org_id: ctx.orgId, user_id: userId })
      .onConflict((oc) => oc.columns(['org_id', 'user_id']).doNothing())
      .execute();
    ctx.audit({ dismissed: true });
    return zMeetingSampleDismissResult.parse({ dismissed: true });
  },
});

export const sampleCommands = [meetingSampleDismiss];
export const sampleQueries = [meetingSampleStatus];
