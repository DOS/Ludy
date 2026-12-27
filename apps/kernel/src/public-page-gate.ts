// SPDX-License-Identifier: AGPL-3.0-only
// Resolves the owning org of a Social, CRM or Meetings public address read-only and gates it on both the org's app switch and
// its billing entitlement (ADR-0053 section 2) before any public read or visitor write runs. Never returns the org id.
import { sql } from 'kysely';
import type { Runtime } from '@ludy/kernel-runtime';

export type SocialPublicPageKind = 'review_link' | 'report_link' | 'short_link' | 'campaign_qr' | 'bio' | 'landing_page' | 'web_chat' | 'calendar_feed';
export type CrmPublicPageKind = 'booking_page' | 'booking_manage' | 'booking_feed' | 'quote_link' | 'order_link' | 'customer_portal_link' | 'feedback_link' | 'gift_card_link' | 'help_center';
export type MeetingsPublicPageKind = 'minutes_link';
export type ProjectsPublicPageKind = 'portal_link' | 'project_intake_form' | 'project_calendar_feed' | 'project_work_order';
export type EmailPublicPageKind = 'signup_form' | 'signup_confirm' | 'unsubscribe' | 'campaign_click' | 'campaign_open';
export type NotesPublicPageKind = 'todo_feed' | 'note_share_link' | 'notebook_share_link';
export type FinancePublicPageKind = 'document_request_link' | 'balance_confirmation_link';

type PublicPageSpec =
  | { module: 'social'; kind: SocialPublicPageKind }
  | { module: 'crm'; kind: CrmPublicPageKind }
  | { module: 'meetings'; kind: MeetingsPublicPageKind }
  | { module: 'projects'; kind: ProjectsPublicPageKind }
  | { module: 'email'; kind: EmailPublicPageKind }
  | { module: 'notes'; kind: NotesPublicPageKind }
  | { module: 'finance'; kind: FinancePublicPageKind };

export async function publicPageAllowedOrg(
  runtime: Runtime,
  spec: PublicPageSpec,
  key: string,
): Promise<string | null> {
  const orgId = await runtime.orgless(async (db) => {
    if (spec.module === 'social') {
      const { rows } = await sql<{ org_id: string | null }>`SELECT ludy_social.public_page_org(${spec.kind}, ${key}) AS org_id`.execute(db);
      return rows[0]?.org_id ?? null;
    }
    if (spec.module === 'crm') {
      const { rows } = await sql<{ org_id: string | null }>`SELECT ludy_crm.public_page_org(${spec.kind}, ${key}) AS org_id`.execute(db);
      return rows[0]?.org_id ?? null;
    }
    if (spec.module === 'projects') {
      const { rows } = await sql<{ org_id: string | null }>`SELECT ludy_projects.public_page_org(${spec.kind}, ${key}) AS org_id`.execute(db);
      return rows[0]?.org_id ?? null;
    }
    if (spec.module === 'email') {
      const { rows } = await sql<{ org_id: string | null }>`SELECT ludy_email.public_page_org(${spec.kind}, ${key}) AS org_id`.execute(db);
      return rows[0]?.org_id ?? null;
    }
    if (spec.module === 'notes') {
      const { rows } = await sql<{ org_id: string | null }>`SELECT ludy_notes.public_page_org(${spec.kind}, ${key}) AS org_id`.execute(db);
      return rows[0]?.org_id ?? null;
    }
    if (spec.module === 'finance') {
      const { rows } = await sql<{ org_id: string | null }>`SELECT ludy_finance.public_page_org(${spec.kind}, ${key}) AS org_id`.execute(db);
      return rows[0]?.org_id ?? null;
    }
    const { rows } = await sql<{ org_id: string | null }>`SELECT ludy_meetings.public_page_org(${spec.kind}, ${key}) AS org_id`.execute(db);
    return rows[0]?.org_id ?? null;
  });
  if (!orgId) return null;
  return (await runtime.appEntitled(orgId, spec.module)) ? orgId : null;
}

export async function publicPageAllowed(runtime: Runtime, spec: PublicPageSpec, key: string): Promise<boolean> {
  return (await publicPageAllowedOrg(runtime, spec, key)) !== null;
}
