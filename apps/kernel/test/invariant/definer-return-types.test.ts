// SPDX-License-Identifier: AGPL-3.0-only
// The rule for what a ludy_meetings SECURITY DEFINER function may return (issue #2575, ADR-0047) and its locked exception (owner decision of 2026-11-15, meetings integrations A6, #3164, extended by one function for B4, #3168, by one for #3499, by one for #4043, by one for #4822, and by one pending for #9313#issuecomment-7773671128),
// tried without a database: every other function that returns text still fails, the named ones (eight active plus pending dy_bundle_meeting_source) pass only with their named columns and exact types (B4, #3168, added chat_post_get the same day; #3499 added terms_for_member_vy; #4043 added glossary_for_recorder; #4822 added minutes_link_view; #9313 added dy_bundle_meeting_source pending Step 1), and `body` is returned by hook_delivery_get and chat_post_get alone.
import { describe, expect, it } from 'vitest';
import { BODY_FUNCTIONS, EXACT_SCHEMA_DEFINERS, HOOK_DEFINER_ARG_TYPES, HOOK_DEFINER_EXECUTORS, HOOK_DEFINER_TEXT, PENDING_HOOK_DEFINER_TEXT, validateDefinerReturnType } from './fixtures/definer-return-types.ts';

const ok = (type: string, name?: string) => validateDefinerReturnType(type, name).ok;

describe('what a ludy_meetings definer may return', () => {
  it('still allows metadata scalars, triggers, key ids and kinds, and the tables of those', () => {
    for (const type of ['void', 'uuid', 'boolean', 'integer', 'bigint', 'smallint', 'timestamp with time zone', 'date', 'bytea', 'trigger', 'SETOF uuid']) expect(ok(type, 'any_function'), type).toBe(true);
    expect(ok('TABLE(org_id uuid, id uuid, kind text)', 'hook_open')).toBe(true);
    expect(ok('TABLE(key_id text, wrapped_key bytea)', 'media_key_get')).toBe(true);
  });

  it('still refuses meeting text from every other function, whatever it is called', () => {
    for (const type of ['text', 'jsonb', 'json', 'text[]', 'character varying', 'TABLE(id uuid, title text)', 'TABLE(id uuid, summary text)', 'TABLE(id uuid, body jsonb)', 'TABLE(id uuid, url text)', 'TABLE(id uuid, fields text[])', 'SETOF text']) {
      expect(ok(type, 'meeting_text_reader'), type).toBe(false);
      expect(ok(type, ''), `${type} with no name`).toBe(false);
      expect(ok(type, 'hook_open'), `${type} from hook_open`).toBe(false);
    }
  });

  it('allows exactly the eight active and one pending named functions their named columns of the named types, and nothing more', () => {
    expect(ok('TABLE(id uuid, url text, fields text[], enabled boolean, paused_reason text, secret_hint text, previous_until timestamp with time zone, failing_since timestamp with time zone, consecutive_failures integer, last_delivery_at timestamp with time zone, last_status text, created_at timestamp with time zone)', 'hook_get')).toBe(true);
    expect(ok('TABLE(hook_id uuid, fields text[])', 'hook_for_publish')).toBe(true);
    expect(ok('TABLE(id uuid, hook_id uuid, type text, body jsonb, status text, attempts integer)', 'hook_delivery_get')).toBe(true);
    expect(ok('TABLE(url text, secret_sealed jsonb, previous_sealed jsonb, user_id uuid)', 'hook_target')).toBe(true);
    expect(ok('TABLE(id uuid, channel_id uuid, kind text, status text, body jsonb, attempts integer)', 'chat_post_get')).toBe(true);
    expect(ok('TABLE(term text)', 'terms_for_member_vy')).toBe(true);
    expect(ok('TABLE(term text)', 'glossary_for_recorder')).toBe(true);
    expect(ok('TABLE(page jsonb)', 'minutes_link_view')).toBe(true);
    expect(ok('TABLE(minutes jsonb)', 'dy_bundle_meeting_source')).toBe(true);
    // A column that is not on the function's list, in any type.
    for (const [name, type] of [
      ['hook_get', 'TABLE(id uuid, url text, title text)'],
      ['hook_get', 'TABLE(id uuid, body jsonb)'],
      ['hook_get', 'TABLE(id uuid, secret_sealed jsonb)'],
      ['hook_for_publish', 'TABLE(hook_id uuid, fields text[], url text)'],
      ['hook_delivery_get', 'TABLE(id uuid, summary text)'],
      ['hook_delivery_get', 'TABLE(id uuid, url text)'],
      ['hook_target', 'TABLE(url text, secret_sealed jsonb, body jsonb)'],
      ['hook_target', 'TABLE(url text, transcript text)'],
      ['chat_post_get', 'TABLE(id uuid, summary text)'],
      ['chat_post_get', 'TABLE(id uuid, url text)'],
      ['chat_post_get', 'TABLE(id uuid, title text)'],
      ['chat_post_get', 'TABLE(id uuid, sealed jsonb)'],
      ['terms_for_member_vy', 'TABLE(term text, title text)'],
      ['terms_for_member_vy', 'TABLE(name text)'],
      ['terms_for_member_vy', 'TABLE(term text, body jsonb)'],
      ['glossary_for_recorder', 'TABLE(term text, title text)'],
      ['glossary_for_recorder', 'TABLE(name text)'],
      ['glossary_for_recorder', 'TABLE(term text, body jsonb)'],
      ['minutes_link_view', 'TABLE(page jsonb, title text)'],
      ['minutes_link_view', 'TABLE(title text)'],
      ['minutes_link_view', 'TABLE(summary text)'],
      ['minutes_link_view', 'TABLE(page jsonb, body jsonb)'],
      ['minutes_link_view', 'TABLE(page jsonb, transcript jsonb)'],
      ['dy_bundle_meeting_source', 'TABLE(minutes jsonb, title text)'],
      ['dy_bundle_meeting_source', 'TABLE(minutes jsonb, kind text)'],
      ['dy_bundle_meeting_source', 'TABLE(minutes jsonb, transcript bytea)'],
      ['dy_bundle_meeting_source', 'TABLE(minutes jsonb, id uuid)'],
      ['dy_bundle_meeting_source', 'TABLE(title text)'],
      ['dy_bundle_meeting_source', 'TABLE(summary text)'],
      ['dy_bundle_meeting_source', 'TABLE(minutes jsonb, body jsonb)'],
      ['dy_bundle_meeting_source', 'TABLE(minutes jsonb, transcript jsonb)'],
    ] as const) expect(ok(type, name), `${name} ${type}`).toBe(false);
    // The right column with another type.
    for (const [name, type] of [
      ['hook_delivery_get', 'TABLE(id uuid, body text)'],
      ['hook_get', 'TABLE(id uuid, fields text)'],
      ['hook_get', 'TABLE(id uuid, url jsonb)'],
      ['hook_target', 'TABLE(url text, secret_sealed text)'],
      ['chat_post_get', 'TABLE(id uuid, body text)'],
      ['chat_post_get', 'TABLE(id uuid, kind jsonb)'],
      ['chat_post_get', 'TABLE(id uuid, status text[])'],
      ['terms_for_member_vy', 'TABLE(term jsonb)'],
      ['terms_for_member_vy', 'TABLE(term text[])'],
      ['glossary_for_recorder', 'TABLE(term jsonb)'],
      ['glossary_for_recorder', 'TABLE(term text[])'],
      ['minutes_link_view', 'TABLE(page text)'],
      ['minutes_link_view', 'TABLE(page text[])'],
      ['dy_bundle_meeting_source', 'TABLE(minutes text)'],
      ['dy_bundle_meeting_source', 'TABLE(minutes text[])'],
    ] as const) expect(ok(type, name), `${name} ${type}`).toBe(false);
    // A scalar return of text is no exception for them either, and a name that is only similar gets nothing.
    expect(ok('text', 'hook_get')).toBe(false);
    expect(ok('text', 'glossary_for_recorder')).toBe(false);
    expect(ok('SETOF text', 'glossary_for_recorder')).toBe(false);
    expect(ok('text', 'minutes_link_view')).toBe(false);
    expect(ok('jsonb', 'minutes_link_view')).toBe(false);
    expect(ok('text', 'dy_bundle_meeting_source')).toBe(false);
    expect(ok('jsonb', 'dy_bundle_meeting_source')).toBe(false);
    for (const name of ['hook_get_all', 'hook_delivery', 'hook_target2', 'Hook_Get', 'hook_gett', 'toString', 'constructor', '__proto__']) expect(ok('TABLE(id uuid, url text)', name), name).toBe(false);
    for (const name of ['glossary_for_recorder_all', 'Glossary_For_Recorder', 'glossary_for_member']) expect(ok('TABLE(term text)', name), name).toBe(false);
    for (const name of ['minutes_link_view_all', 'Minutes_Link_View', 'minutes_link_get', 'minutes_view']) expect(ok('TABLE(page jsonb)', name), name).toBe(false);
    for (const name of ['dy_bundle_meeting_source_all', 'Dy_Bundle_Meeting_Source', 'dy_bundle_source', 'dy_bundle_meeting_view', 'toString', 'constructor', '__proto__']) expect(ok('TABLE(minutes jsonb)', name), name).toBe(false);
    expect(ok('uuid', 'dy_bundle_meeting_source')).toBe(false);
  });

  it('lets only hook_delivery_get and chat_post_get return a column named body, in any type', () => {
    expect(BODY_FUNCTIONS).toEqual(['hook_delivery_get', 'chat_post_get']);
    for (const name of ['hook_get', 'hook_for_publish', 'hook_target', 'terms_for_member_vy', 'glossary_for_recorder', 'minutes_link_view', 'dy_bundle_meeting_source', 'hook_open', 'chat_open', 'chat_target_get', 'chat_record', 'other']) expect(validateDefinerReturnType('TABLE(id uuid, body bytea)', name).ok, `${name} body bytea`).toBe(false);
    expect(validateDefinerReturnType('TABLE(id uuid, body bytea)', 'hook_delivery_get').ok, 'bytea is a scalar the rule allows; the exception names body as jsonb').toBe(true);
    expect(validateDefinerReturnType('TABLE(id uuid, body jsonb)', 'hook_delivery_get').ok).toBe(true);
    expect(validateDefinerReturnType('TABLE(id uuid, body jsonb)', 'chat_post_get').ok).toBe(true);
  });

  it('pins the executors of the eight active and one pending definers to one login role each, and no more functions than these nine', () => {
    expect(Object.keys(HOOK_DEFINER_TEXT).sort()).toEqual(['chat_post_get', 'glossary_for_recorder', 'hook_delivery_get', 'hook_for_publish', 'hook_get', 'hook_target', 'minutes_link_view', 'terms_for_member_vy']);
    expect(Object.keys(PENDING_HOOK_DEFINER_TEXT).sort()).toEqual(['dy_bundle_meeting_source']);
    expect(HOOK_DEFINER_EXECUTORS).toEqual({
      hook_get: ['ludy_app'],
      hook_for_publish: ['ludy_app'],
      hook_delivery_get: ['ludy_worker'],
      hook_target: ['ludy_worker'],
      chat_post_get: ['ludy_worker'],
      terms_for_member_vy: ['ludy_worker'],
      glossary_for_recorder: ['ludy_app'],
      minutes_link_view: ['ludy_app'],
      dy_bundle_meeting_source: ['ludy_worker'],
    });
    expect(HOOK_DEFINER_ARG_TYPES).toEqual({
      dy_bundle_meeting_source: ['uuid', 'uuid'],
    });
    expect([...EXACT_SCHEMA_DEFINERS]).toEqual(['dy_bundle_meeting_source']);
    expect(Object.keys(HOOK_DEFINER_EXECUTORS).sort()).toEqual([...Object.keys(HOOK_DEFINER_TEXT), ...Object.keys(PENDING_HOOK_DEFINER_TEXT)].sort());
  });
});
