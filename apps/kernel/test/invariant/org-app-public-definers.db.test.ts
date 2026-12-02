// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7), so main's copy guards a later restatement of these functions. The public definers of Social and CRM carry the app check
// (ADR-0053, slice c C2): each function that finds the org of a public link, slug or feed asks ludy_kernel.org_app_on for its app, so an off app answers like an
// address that never existed (the Finance one drops the bank feed notice). The behaviour of the shared lookups is in the social and CRM suites; this pins that none
// of those listed here lost the check in a later migration. Set CROVE_TEST_ADMIN_URL to a superuser URL.
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '@ludy/db/migrate';
import { createDbClient, resolveDbIdentifiers, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// The function and the app whose check its body carries.
const CHECKED: ReadonlyArray<readonly [string, string]> = [
  ['ludy_social.review_link_by_token(text,boolean)', 'social'],
  ['ludy_social.report_link_view(text)', 'social'],
  ['ludy_social.short_link_hit(text,boolean)', 'social'],
  ['ludy_social.bio_page_view(text)', 'social'],
  ['ludy_social.bio_page_go(text,text,boolean)', 'social'],
  ['ludy_social.bio_page_file(text,uuid)', 'social'],
  ['ludy_social.calendar_feed_events(text)', 'social'],
  ['ludy_social.public_page_org(text,text)', 'social'],
  ['ludy_crm.booking_feed_events(text)', 'crm'],
  ['ludy_crm.booking_event_type(text,text)', 'crm'],
  ['ludy_crm.booking_manage_find(text,text,text)', 'crm'],
  ['ludy_crm.quote_link_view(text)', 'crm'],
  ['ludy_crm.quote_link_logo(text)', 'crm'],
  ['ludy_crm.public_page_org(text,text)', 'crm'],
  ['ludy_meetings.minutes_link_view(text)', 'meetings'],
  ['ludy_meetings.public_page_org(text,text)', 'meetings'],
  ['ludy_finance.bank_feed_notice_claim(integer)', 'finance'],
  ['ludy_finance.misa_amis_callback_claim(integer)', 'finance'],
  ['ludy_finance.bank_feed_hook_lookup(text,text)', 'finance'],
  ['ludy_finance.bank_feed_hook_put_notice(uuid,text,text,text,text,text)', 'finance'],
  ['ludy_finance.bank_feed_hook_claim(integer)', 'finance'],
  ['ludy_finance.marketplace_hook_lookup(text,text)', 'finance'],
  ['ludy_finance.marketplace_hook_put_notice(uuid,text,text,text,bytea,text)', 'finance'],
  ['ludy_finance.marketplace_app_push_put(text,text,text,text,text,bytea,text)', 'finance'],
  ['ludy_finance.marketplace_hook_claim(integer)', 'finance'],
  ['ludy_kernel.meeting_platform_ring(text,text)', 'meetings'],
  ['ludy_sign.public_token_resolve(text,boolean)', 'sign'],
  ['ludy_sign.public_pdf_source(text)', 'sign'],
  ['ludy_sign.public_verify_certificate(text,text)', 'sign'],
  ['ludy_sign.public_record_view(text,text,text)', 'sign'],
  ['ludy_sign.public_request_otp(text,text)', 'sign'],
  ['ludy_sign.public_verify_otp(text,text,text,text)', 'sign'],
  ['ludy_sign.public_submit(text,boolean,text,text,jsonb,text,text,text)', 'sign'],
  ['ludy_sign.public_decline(text,text,text,text)', 'sign'],
  ['ludy_sign.public_delegate(text,text,text,text,text,text,text)', 'sign'],
  ['ludy_sign.public_direct_resolve(text,text)', 'sign'],
  ['ludy_sign.public_direct_pdf_source(text,text)', 'sign'],
  ['ludy_sign.public_direct_request_otp(text,text,text)', 'sign'],
  ['ludy_sign.public_direct_verify_otp(text,text,text,text)', 'sign'],
  ['ludy_sign.public_direct_start(text,text,text,text,text,text,text)', 'sign'],
  ['ludy_sign.public_hub_list(text)', 'sign'],
  ['ludy_sign.public_hub_resolve(text,uuid,text)', 'sign'],
  ['ludy_sign.public_hub_pdf_source(text,uuid,text)', 'sign'],
  ['ludy_sign.public_hub_request_otp(text,uuid,text,text)', 'sign'],
  ['ludy_sign.public_hub_verify_otp(text,uuid,text,text,text)', 'sign'],
  ['ludy_sign.public_hub_start(text,uuid,text,text,text,text,text,text)', 'sign'],
  ['ludy_sign.public_attachment_preflight(text,uuid)', 'sign'],
  ['ludy_sign.public_record_attachment(text,uuid,text,text,integer,text,text,text,text,text)', 'sign'],
  ['ludy_sign.public_deposit_qr_source(text)', 'sign'],
  ['ludy_sign.public_deposit_notice_preflight(text)', 'sign'],
  ['ludy_sign.public_record_deposit_notice(text,text,text,text,integer,text,text,text,text)', 'sign'],
  ['ludy_sign.api_key_authenticate(text)', 'sign'],
  ['ludy_sign.api_key_envelopes_list(text,text,integer)', 'sign'],
  ['ludy_sign.api_key_envelope_get(text,uuid)', 'sign'],
  ['ludy_sign.api_key_envelope_file_source(text,uuid,text)', 'sign'],
  ['ludy_sign.api_key_templates_list(text,integer)', 'sign'],
  ['ludy_sign.api_key_create_draft_from_template(text,uuid,text,text,text,timestamptz,boolean,jsonb,jsonb,text,text)', 'sign'],
  ['ludy_projects.public_roadmap_view(text,text,text,text)', 'projects'],
  ['ludy_projects.public_roadmap_resolve_board(text,text,text)', 'projects'],
  ['ludy_projects.public_roadmap_otp_request(text,text,text,text,text)', 'projects'],
  ['ludy_projects.public_roadmap_otp_verify(text,text,text,text,text)', 'projects'],
  ['ludy_projects.public_roadmap_claim_resolve(text,text,text)', 'projects'],
  ['ludy_projects.public_roadmap_submit_idea(text,text,text,text,text,text,text,text,uuid)', 'projects'],
  ['ludy_projects.public_roadmap_vote(text,text,uuid,text,text,text,boolean,text,text)', 'projects'],
  ['ludy_projects.public_roadmap_subscribe(text,text,boolean,text,text,text,text,text)', 'projects'],
  ['ludy_projects.public_roadmap_unsubscribe(text,text,text)', 'projects'],
];

// Step 0 of 2 (#5383, #5706, v0.3.18 promotion): public definers introduced on dev before reaching main.
// Skipped while absent on main (to_regprocedure(...) IS NULL), and strictly verified once present on dev.
const PENDING_CHECKED: ReadonlyArray<readonly [string, string]> = [
  ['ludy_hr.public_careers_resolve_opening(text,uuid)', 'hr'],
  ['ludy_hr.public_careers_list_openings(text)', 'hr'],
  ['ludy_hr.public_careers_submit_application(text,uuid,text,text,text,integer,text[],numeric,text,uuid,timestamptz,text,text,text,integer,text,text,text)', 'hr'],
];

suite('the public definers carry the app check (ADR-0053, C2)', () => {
  const dbName = `ludy_test_public_definers_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
  });

  afterAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('asks org_app_on for its own app in every function that finds the org of a public address', async () => {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      for (const [fn, app] of CHECKED) {
        const { rows } = await client.query<{ def: string; secdef: boolean }>('SELECT pg_get_functiondef($1::regprocedure) AS def, prosecdef AS secdef FROM pg_proc WHERE oid = $1::regprocedure', [fn]);
        // The review link lookup is a plain helper of the definers; every other function of the list is itself one.
        if (fn !== 'ludy_social.review_link_by_token(text,boolean)') expect(rows[0]?.secdef, fn).toBe(true);
        expect(rows[0]?.def, fn).toMatch(new RegExp(`ludy_kernel\\.org_app_on\\([a-z0-9_]+\\.org_id, '${app}'\\)`));
      }
      for (const [fn, app] of PENDING_CHECKED) {
        const reg = await client.query<{ oid: string | null }>('SELECT pg_catalog.to_regprocedure($1::text)::text AS oid', [fn]);
        if (!reg.rows[0]?.oid) continue;
        const { rows } = await client.query<{ def: string; secdef: boolean }>('SELECT pg_get_functiondef($1::regprocedure) AS def, prosecdef AS secdef FROM pg_proc WHERE oid = $1::regprocedure', [fn]);
        expect(rows[0]?.secdef, fn).toBe(true);
        expect(rows[0]?.def, fn).toMatch(new RegExp(`ludy_kernel\\.org_app_on\\([a-z0-9_]+\\.org_id, '${app}'\\)`));
      }
    } finally {
      await client.end();
    }
  });
});
