// SPDX-License-Identifier: AGPL-3.0-only
// What a SECURITY DEFINER function of ludy_meetings may return (the rule of meetings-readers.db.test.ts, issue #2575, ADR-0047): metadata scalars only, never meeting text, with ONE narrow and
// locked exception decided by the owner on 2026-11-15 in the Meetings PO's chat (meetings integrations A6, issue #3164, the member's minutes webhook), extended by exactly one function the same day
// for B4 (issue #3168, minutes posted to Slack and Teams), by one more for #3499 (the term list of names sent with the audio, ADR-0047 point 5 as amended 2026-11-16;
// owner decision of 2026-11-17 in the Meetings PO session: asked "add a sixth exception to the meetings definer-return rule: one text column `term`, worker login only, behind the audio gate, in two steps", the owner answered "1."),
// and by one more for #4043 (the org glossary terms read for the recorder's own text features; owner decision of 2026-11-20 UTC / 2026-11-21 +07:00 in the AI Meeting Notes PO session popup A1, #4043#issuecomment-7048555673: JOY selected Option 1, a narrow recorder-only definer returning `term text` after a user-context recorder check, pre-listed in an invariant PR first),
// and by one more for #4822 (the published minutes read through a link by a person outside the org; owner decision of 2026-11-25 relayed by the Meetings PO, quoted at #4822#issuecomment-7154345140: the 8th locked exception, `minutes_link_view`, option 1, pre-listed in an invariant PR first),
// and by one more for #9313 (published org-visible deal-linked meeting minutes read by worker for Dy Action Bundle generation, ADR-0047 point 7; owner decision of 2026-12-16 at #9313#issuecomment-7773671128: the 9th locked exception, `dy_bundle_meeting_source`, Option 1, single `minutes jsonb` column, executable by `ludy_worker` alone, pre-listed in two steps via `PENDING_HOOK_DEFINER_TEXT` first):
// nine named functions (eight active plus one pending Step 1 graduation) may return named columns of named types, because the delivery job must read the address, the sealed secrets and the stored body of what it sends, the tables are definer-only, the transcription run must read the names it
// sends behind the audio door, the recorder's text features must read the org glossary while members cannot read the glossary table directly, the public minutes page must read the published minutes of one linked meeting for a reader who is no member, and the CRM worker must read org-visible published minutes of deal-linked meetings (`dy_bundle_meeting_source`). The exception is exact:
// a function name, a column name and a column type, each pinned, and the roles that may execute the function are pinned with it (HOOK_DEFINER_EXECUTORS, asserted by the database test).
// Anything else in ludy_meetings that returns text, jsonb or an array of text still fails. Kept in this directory so the suite stays self-contained.

const ALLOWED_SCALARS = new Set(['void', 'uuid', 'boolean', 'integer', 'bigint', 'smallint', 'timestamp with time zone', 'date', 'bytea']);

// The exception: function -> column -> exact type. `body` is the webhook body (the title, summary, decisions and action items the recorder ticked, built in their own publish transaction and
// wiped when the delivery settles); it may be returned by hook_delivery_get and by chat_post_get (B4: the message of a queued post to a Slack or Teams channel, deleted when the post settles), and by nothing else.
export const HOOK_DEFINER_TEXT: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  hook_get: { url: 'text', fields: 'text[]', paused_reason: 'text', secret_hint: 'text', last_status: 'text' },
  hook_for_publish: { fields: 'text[]' },
  hook_delivery_get: { type: 'text', status: 'text', body: 'jsonb' },
  hook_target: { url: 'text', secret_sealed: 'jsonb', previous_sealed: 'jsonb' },
  chat_post_get: { kind: 'text', status: 'text', body: 'jsonb' },
  // #3499: the display names and party names of one meeting, for the recorder's own transcription run only (it runs the audio door's whole gate first); no other column.
  terms_for_member_vy: { term: 'text' },
  // #4043: the org's glossary terms for the recorder's own text runs only (behind the recorder check in a user context); no other column.
  glossary_for_recorder: { term: 'text' },
  // #4822: the published minutes of the one meeting a live link names, for the outsider's page only: ONE jsonb column `page` (the title, the summary, the decisions, the action items and the org's name,
  // published rows only; the meeting id comes only from the resolved link row, never from the caller). Zero rows for every refusal. No other column.
  minutes_link_view: { page: 'jsonb' },
};

// Pre-listed pending Step 1 exception (#9313#issuecomment-7773671128) graduating into HOOK_DEFINER_TEXT alongside its migration:
// permits the definer's exact signature during Step 1 without weakening the #5033 check requiring active HOOK_DEFINER_TEXT entries in Postgres.
export const PENDING_HOOK_DEFINER_TEXT: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // #9313: published org-visible deal-linked meeting summary, decisions, dealIds, and outward-safe action item titles for CRM Dy Action Bundle evaluation/generation (`ludy_worker` in `ctx_actor_type() = 'system'` alone). ONE jsonb column `minutes`, never `body`, never raw transcripts, never attendees-only meetings, never expired retention text.
  dy_bundle_meeting_source: { minutes: 'jsonb' },
};

// The roles that may execute each exception, and nobody else (PUBLIC, ludy_tenant, ludy_definer_tenant and the login role of the other side get nothing). The function's owner is not a grantee.
export const HOOK_DEFINER_EXECUTORS: Readonly<Record<string, readonly string[]>> = {
  hook_get: ['ludy_app'],
  hook_for_publish: ['ludy_app'],
  hook_delivery_get: ['ludy_worker'],
  hook_target: ['ludy_worker'],
  chat_post_get: ['ludy_worker'],
  terms_for_member_vy: ['ludy_worker'],
  glossary_for_recorder: ['ludy_app'],
  minutes_link_view: ['ludy_app'],
  dy_bundle_meeting_source: ['ludy_worker'],
};

// Exact parameter signatures pinned for strictly locked exceptions (#9313#issuecomment-7773671128).
export const HOOK_DEFINER_ARG_TYPES: Readonly<Record<string, readonly string[]>> = {
  dy_bundle_meeting_source: ['uuid', 'uuid'],
};

// Strictly locked single-column/exact-column exceptions where extra ALLOWED_SCALARS or key_id/kind columns are refused.
export const EXACT_SCHEMA_DEFINERS: ReadonlySet<string> = new Set(['dy_bundle_meeting_source']);

// The only two functions that may return a column named `body`, whatever its type.
export const BODY_FUNCTIONS: readonly string[] = ['hook_delivery_get', 'chat_post_get'];

// `proname` is the function's name without its schema; `rawRetType` is pg_get_function_result.
export function validateDefinerReturnType(rawRetType: string, proname = ''): { ok: boolean; reason?: string } {
  const norm = rawRetType.toLowerCase().trim();
  if (norm === 'trigger') return { ok: true };
  const stripped = norm.replace(/^setof\s+/, '');
  const exception = Object.hasOwn(HOOK_DEFINER_TEXT, proname)
    ? HOOK_DEFINER_TEXT[proname]
    : Object.hasOwn(PENDING_HOOK_DEFINER_TEXT, proname)
      ? PENDING_HOOK_DEFINER_TEXT[proname]
      : undefined;
  const exactOnly = EXACT_SCHEMA_DEFINERS.has(proname);
  if (!exactOnly && ALLOWED_SCALARS.has(stripped)) return { ok: true };
  const tableMatch = stripped.match(/^table\s*\((.*)\)$/);
  if (tableMatch) {
    const cols = (tableMatch[1] as string).split(',').map((c) => c.trim()).filter(Boolean);
    if (cols.length === 0) return { ok: false, reason: 'empty TABLE(...) definition' };
    if (exactOnly && (!exception || cols.length !== Object.keys(exception).length)) {
      return { ok: false, reason: `${proname} must return strictly its exact approved columns (${exception ? Object.keys(exception).join(', ') : 'none'})` };
    }
    for (const col of cols) {
      const parts = col.split(/\s+/);
      const colName = parts[0] as string;
      const colType = parts.slice(1).join(' ');
      if (colName === 'body' && !BODY_FUNCTIONS.includes(proname)) return { ok: false, reason: `a column named body is returned only by ${BODY_FUNCTIONS.join(' and ')}: ${proname || '(function)'} has ${col}` };
      if (!exactOnly && ALLOWED_SCALARS.has(colType)) continue;
      if (!exactOnly && (colType === 'text' || colType === 'varchar' || colType === 'character varying') && (colName === 'key_id' || colName === 'kind')) continue;
      if (exception && Object.hasOwn(exception, colName) && exception[colName] === colType) continue;
      return { ok: false, reason: `disallowed column in TABLE(...): ${col} (type ${colType} not permitted for ${colName})` };
    }
    return { ok: true };
  }
  return { ok: false, reason: `disallowed return type: ${rawRetType}` };
}
