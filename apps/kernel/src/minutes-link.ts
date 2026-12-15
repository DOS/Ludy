// SPDX-License-Identifier: AGPL-3.0-only
// The public side of minutes links (#4822): the page sends the link's token and gets the published minutes of one meeting. It runs the migration's definer on the control plane as the API
// login role; the token is the only credential, and a malformed body, a bad, expired or revoked token, a switch that is off, an app that is off (both org toggle and billing entitlement, #4903) and minutes that are not published
// all get the same answer (null). What the definer returns is checked again here against the page's strict schema, so a key it should not carry never reaches a stranger.
import { sql } from 'kysely';
import { z } from 'zod';
import { MINUTES_TOKEN_PATTERN, holdsContactDetail, zMinutesPage, type MinutesPage } from '@ludy/kernel-contract';
import type { Runtime } from '@ludy/kernel-runtime';
import { publicPageAllowed } from './public-page-gate.ts';

export const MINUTES_VIEWS_PER_MINUTE = 60;

const zView = z.strictObject({ token: z.string().regex(MINUTES_TOKEN_PATTERN) });

export async function minutesView(runtime: Runtime, body: unknown): Promise<MinutesPage | null> {
  const input = zView.safeParse(body);
  if (!input.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'meetings', kind: 'minutes_link' }, input.data.token))) return null;
  const page = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ page: unknown }>`SELECT page FROM ludy_meetings.minutes_link_view(${input.data.token})`.execute(db);
    return rows[0]?.page ?? null;
  });
  if (page === null) return null;
  const parsed = zMinutesPage.safeParse(page);
  if (!parsed.success) return null;
  // The due words of an item are free text: one that holds a phone number, an email or a link is not sent to a stranger, with the rule the app applies to a title (#8881).
  // The item is judged again by the rule of today, as the webhook does (#8903): the definer leaves out the items whose stored flag says `contact_in_title`, and an item written before a fix of the rule has no such flag, so a
  // title that holds a contact detail now is left out here and counted in `leftOut`, as the others are. The stored flag is left as it is: no backfill.
  const kept = parsed.data.actionItems.filter((i) => !holdsContactDetail(i.text));
  const withheld = parsed.data.actionItems.length - kept.length;
  return {
    ...parsed.data,
    actionItems: kept.map((i) => (i.due !== null && holdsContactDetail(i.due) ? { ...i, due: null } : i)),
    leftOut: Math.min(100, parsed.data.leftOut + withheld),
  };
}
