// SPDX-License-Identifier: AGPL-3.0-only
// Public read-only Project Calendar .ics / webcal:// subscription feed (#9409, Refs #9407, ADR-0037):
// GET /cal/<token>.ics delegates to this helper when a 43-char base64url token belongs to a project feed.
// Enforces publicPageAllowed (org_app_on + active member + private project visibility + billing entitlement),
// reads through SECURITY DEFINER ludy_projects.project_calendar_feed_events(text), and emits RFC 5545 output.
import { sql } from 'kysely';
import {
  PROJECT_CALENDAR_FEED_TOKEN_PATTERN,
  buildProjectCalendarIcs,
  type ProjectCalendarIcsMilestone,
  type ProjectCalendarIcsTask,
} from '@ludy/kernel-contract';
import type { Runtime } from '@ludy/kernel-runtime';
import { DEFAULT_BRAND_NAME } from './config.ts';
import { publicPageAllowed } from './public-page-gate.ts';

export interface ProjectCalendarFeedData {
  slug: string;
  projectId: string;
  projectName: string | null;
  privacyMasked: boolean;
  includeMilestones: boolean;
  includeTasks: boolean;
  milestones: ProjectCalendarIcsMilestone[];
  tasks: ProjectCalendarIcsTask[];
}

/**
 * Resolves and authorizes an orgless project calendar feed token read-only.
 * Returns null (which maps to opaque 404 on /cal/:file) for malformed, unknown, revoked, rotated,
 * non-member, disabled, deleted-project, or unentitled/module-off tokens.
 */
export async function projectCalendarFeed(
  runtime: Runtime,
  token: string,
): Promise<ProjectCalendarFeedData | null> {
  if (!PROJECT_CALENDAR_FEED_TOKEN_PATTERN.test(token)) return null;
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'project_calendar_feed' }, token))) {
    return null;
  }
  return runtime.orgless(async (db) => {
    const { rows } = await sql<{ feed: ProjectCalendarFeedData | null }>`
      SELECT ludy_projects.project_calendar_feed_events(${token}) AS feed
    `.execute(db);
    return rows[0]?.feed ?? null;
  });
}

/** Renders an authorized ProjectCalendarFeedData payload as RFC 5545 iCalendar text. */
export function renderProjectCalendarFeedIcs(
  feed: ProjectCalendarFeedData,
  publicUrl: string,
  now: Date,
  brand = DEFAULT_BRAND_NAME,
  locale: 'vi' | 'en' = 'vi',
): string {
  return buildProjectCalendarIcs(feed, {
    publicUrl,
    now,
    brand,
    locale,
    uidPrefix: 'feed',
  });
}
