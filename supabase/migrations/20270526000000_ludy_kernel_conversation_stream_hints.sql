-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy kernel (issue #8202): bounded, scope-filtered realtime invalidation hints for conversations on ludy_stream.
-- Idempotent; applied files stay untouched.
--
-- Two scoped hint types travel on ludy_stream:
--   - `conversation`: new thread, thread metadata/status/assignee/intent/contact update, new message, note, draft,
--     composing change, or thread delete. Open threads refresh incrementally with `afterSeq`.
--   - `conversation_message`: in-place update or delete of an existing message (hide/unhide, platform redaction,
--     send_state settle, PDPL partial erasure, retention message delete), stored attachment (`state -> 'stored'`),
--     or private-reply child linked to a parent comment thread. Open threads perform one full reconciliation read.
--
-- Payloads carry `<org_id> <type> <conversation_id> ~<pub|priv>:<channel_connection_id>` (ids and routing tags only,
-- never message body, contact name, or PII). The API strips the routing suffix before emitting `{type, id}` over SSE
-- and filters each open stream by the member's direct-read permission (`pub` for comment_thread, `priv` for
-- direct/email/lead) and channel_access list, matching ludy_kernel.conversation_access(..., false).
--
-- Bounding matches 20270327060000_ludy_kernel_party_stream_hints_bounded.sql: at most 20 distinct conversation ids per
-- (type, org_id, audience, channel_connection_id) per transaction, then one nil sentinel id
-- (00000000-0000-0000-0000-000000000000) on the 21st distinct conversation, and nothing after, stored in the single
-- transaction-local JSONB GUC `ludy.stream_hint_counts`.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_stream_hint_batch(
  p_type text,
  p_orgs uuid[],
  p_ids uuid[],
  p_audiences text[],
  p_channels uuid[]
) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_tx text;
  v_raw text;
  v_envelope pg_catalog.jsonb;
  v_counts_raw pg_catalog.jsonb;
  v_counts pg_catalog.jsonb;
  v_batch record;
  v_key text;
  v_entry pg_catalog.jsonb;
  v_ids text[];
  v_id uuid;
  v_id_text text;
  v_many boolean;
  v_dirty boolean;
  v_next pg_catalog.jsonb;
  v_patch_keys text[] := ARRAY[]::text[];
  v_patch_vals pg_catalog.jsonb[] := ARRAY[]::pg_catalog.jsonb[];
  v_patch pg_catalog.jsonb;
BEGIN
  IF p_type IS NULL OR p_type NOT IN ('conversation', 'conversation_message') THEN
    RAISE EXCEPTION 'STREAM_HINT_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_orgs IS NULL OR p_ids IS NULL OR p_audiences IS NULL OR p_channels IS NULL THEN
    RETURN;
  END IF;
  IF pg_catalog.cardinality(p_orgs) <> pg_catalog.cardinality(p_ids)
     OR pg_catalog.cardinality(p_orgs) <> pg_catalog.cardinality(p_audiences)
     OR pg_catalog.cardinality(p_orgs) <> pg_catalog.cardinality(p_channels) THEN
    RAISE EXCEPTION 'STREAM_HINT_INVALID' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.cardinality(p_orgs) = 0 THEN
    RETURN;
  END IF;
  IF pg_catalog.array_ndims(p_orgs) <> 1
     OR pg_catalog.array_ndims(p_ids) <> 1
     OR pg_catalog.array_ndims(p_audiences) <> 1
     OR pg_catalog.array_ndims(p_channels) <> 1 THEN
    RAISE EXCEPTION 'STREAM_HINT_INVALID' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.unnest(p_audiences) AS a(val)
    WHERE a.val IS NOT NULL AND a.val NOT IN ('pub', 'priv')
  ) THEN
    RAISE EXCEPTION 'STREAM_HINT_INVALID' USING ERRCODE = '22023';
  END IF;

  v_tx := pg_catalog.pg_current_xact_id()::text;
  v_raw := NULLIF(pg_catalog.current_setting('ludy.stream_hint_counts', true), '');
  v_counts := '{}'::pg_catalog.jsonb;
  IF v_raw IS NOT NULL AND pg_catalog.pg_input_is_valid(v_raw, 'jsonb') THEN
    v_envelope := v_raw::pg_catalog.jsonb;
    IF pg_catalog.jsonb_typeof(v_envelope) = 'object'
       AND pg_catalog.jsonb_typeof(pg_catalog.jsonb_extract_path(v_envelope, 'tx')) = 'string'
       AND pg_catalog.jsonb_extract_path(v_envelope, 'tx') IS NOT DISTINCT FROM pg_catalog.to_jsonb(v_tx) THEN
      v_counts_raw := pg_catalog.jsonb_extract_path(v_envelope, 'counts');
      IF v_counts_raw IS NOT NULL AND pg_catalog.jsonb_typeof(v_counts_raw) = 'object' THEN
        v_counts := v_counts_raw;
      END IF;
    END IF;
  END IF;

  FOR v_batch IN
    SELECT t.org_id, t.audience, t.channel_id, pg_catalog.array_agg(t.id ORDER BY t.ord) AS ids
    FROM ROWS FROM (
      pg_catalog.unnest(p_orgs),
      pg_catalog.unnest(p_ids),
      pg_catalog.unnest(p_audiences),
      pg_catalog.unnest(p_channels)
    ) WITH ORDINALITY AS t(org_id, id, audience, channel_id, ord)
    WHERE t.org_id IS NOT NULL AND t.id IS NOT NULL AND t.audience IS NOT NULL AND t.channel_id IS NOT NULL
    GROUP BY t.org_id, t.audience, t.channel_id
    ORDER BY t.org_id, t.audience, t.channel_id
  LOOP
    v_key := p_type || ':' || v_batch.org_id::text || ':' || v_batch.audience || ':' || v_batch.channel_id::text;
    v_entry := pg_catalog.jsonb_extract_path(v_counts, v_key);
    IF v_entry = '"many"'::pg_catalog.jsonb THEN
      CONTINUE;
    END IF;

    v_ids := ARRAY[]::text[];
    IF v_entry IS NOT NULL THEN
      IF pg_catalog.jsonb_typeof(v_entry) = 'array' THEN
        IF pg_catalog.jsonb_array_length(v_entry) <= 20
           AND NOT EXISTS (
             SELECT 1 FROM pg_catalog.jsonb_array_elements(v_entry) AS e(val)
             WHERE pg_catalog.jsonb_typeof(e.val) IS DISTINCT FROM 'string'
           )
           AND NOT EXISTS (
             SELECT 1 FROM pg_catalog.jsonb_array_elements_text(v_entry) AS s(txt)
             WHERE s.txt IS NULL OR s.txt !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           ) THEN
          SELECT
            CASE
              WHEN pg_catalog.count(DISTINCT s.txt) = pg_catalog.jsonb_array_length(v_entry)
                THEN COALESCE(pg_catalog.array_agg(s.txt ORDER BY s.ord), ARRAY[]::text[])
              ELSE ARRAY[]::text[]
            END
          INTO v_ids
          FROM pg_catalog.jsonb_array_elements_text(v_entry) WITH ORDINALITY AS s(txt, ord);
        END IF;
      END IF;
    END IF;

    v_many := false;
    v_dirty := false;
    FOREACH v_id IN ARRAY v_batch.ids LOOP
      v_id_text := v_id::text;
      IF v_id_text = ANY(v_ids) THEN
        CONTINUE;
      END IF;
      IF COALESCE(pg_catalog.cardinality(v_ids), 0) < 20 THEN
        PERFORM pg_catalog.pg_notify(
          'ludy_stream',
          v_batch.org_id::text || ' ' || p_type || ' ' || v_id_text || ' ~' || v_batch.audience || ':' || v_batch.channel_id::text
        );
        v_ids := pg_catalog.array_append(v_ids, v_id_text);
        v_dirty := true;
      ELSE
        PERFORM pg_catalog.pg_notify(
          'ludy_stream',
          v_batch.org_id::text || ' ' || p_type || ' 00000000-0000-0000-0000-000000000000 ~' || v_batch.audience || ':' || v_batch.channel_id::text
        );
        v_many := true;
        v_dirty := true;
        EXIT;
      END IF;
    END LOOP;

    IF v_dirty THEN
      IF v_many THEN
        v_next := '"many"'::pg_catalog.jsonb;
      ELSE
        v_next := pg_catalog.to_jsonb(v_ids);
      END IF;
      v_patch_keys := pg_catalog.array_append(v_patch_keys, v_key);
      v_patch_vals := pg_catalog.array_append(v_patch_vals, v_next);
    END IF;
  END LOOP;

  IF COALESCE(pg_catalog.cardinality(v_patch_keys), 0) > 0 THEN
    SELECT pg_catalog.jsonb_object_agg(u.k, u.v)
    INTO v_patch
    FROM ROWS FROM (pg_catalog.unnest(v_patch_keys), pg_catalog.unnest(v_patch_vals)) AS u(k, v);
    PERFORM pg_catalog.set_config(
      'ludy.stream_hint_counts',
      pg_catalog.jsonb_build_object('tx', v_tx, 'counts', pg_catalog.jsonb_concat(v_counts, v_patch))::text,
      true
    );
  END IF;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_stream_hint_batch(text, uuid[], uuid[], text[], uuid[])
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant, ludy_definer_einvoice, ludy_auth_reader, ludy_prober, ludy_reporter;

-- ---------------------------------------------------------------------------------------------------------------------
-- ludy_kernel.conversation triggers (INSERT, UPDATE, DELETE)
-- ---------------------------------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_stream_hint_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_orgs uuid[];
  v_ids uuid[];
  v_audiences text[];
  v_channels uuid[];
  v_p_orgs uuid[];
  v_p_ids uuid[];
  v_p_audiences text[];
  v_p_channels uuid[];
BEGIN
  -- Named ('conversation', 'id'); ludy_stream is the channel (discovered by stream-legal-entity invariant).
  IF TG_LEVEL <> 'STATEMENT' OR TG_OP <> 'INSERT' OR TG_NARGS <> 2 OR TG_ARGV[0] <> 'conversation' OR TG_ARGV[1] <> 'id' THEN
    RAISE EXCEPTION 'STREAM_HINT_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT
    pg_catalog.array_agg(x.org_id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.audience ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.channel_id ORDER BY x.org_id, x.audience, x.channel_id, x.id)
  INTO v_orgs, v_ids, v_audiences, v_channels
  FROM (
    SELECT d.org_id, d.id, d.audience, d.channel_id,
           pg_catalog.row_number() OVER (PARTITION BY d.org_id, d.audience, d.channel_id ORDER BY d.id) AS rn
    FROM (
      SELECT DISTINCT n.org_id, n.id,
             CASE WHEN n.kind = 'comment_thread' THEN 'pub' ELSE 'priv' END AS audience,
             n.channel_connection_id AS channel_id
      FROM new_rows n
      WHERE n.org_id IS NOT NULL AND n.id IS NOT NULL AND n.channel_connection_id IS NOT NULL
    ) d
  ) x
  WHERE x.rn <= 21;
  IF v_orgs IS NOT NULL THEN
    PERFORM ludy_kernel.conversation_stream_hint_batch('conversation', v_orgs, v_ids, v_audiences, v_channels);
  END IF;
  -- A newly inserted private-reply child updates `privateReplyConversationId` on an existing comment in its parent thread.
  SELECT
    pg_catalog.array_agg(x.org_id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.audience ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.channel_id ORDER BY x.org_id, x.audience, x.channel_id, x.id)
  INTO v_p_orgs, v_p_ids, v_p_audiences, v_p_channels
  FROM (
    SELECT d.org_id, d.id, d.audience, d.channel_id,
           pg_catalog.row_number() OVER (PARTITION BY d.org_id, d.audience, d.channel_id ORDER BY d.id) AS rn
    FROM (
      SELECT DISTINCT p.org_id, p.id,
             CASE WHEN p.kind = 'comment_thread' THEN 'pub' ELSE 'priv' END AS audience,
             p.channel_connection_id AS channel_id
      FROM new_rows n
      JOIN ludy_kernel.conversation p ON p.org_id = n.org_id AND p.id = n.parent_conversation_id
      WHERE n.parent_conversation_id IS NOT NULL
        AND p.org_id IS NOT NULL AND p.id IS NOT NULL AND p.channel_connection_id IS NOT NULL
    ) d
  ) x
  WHERE x.rn <= 21;
  IF v_p_orgs IS NOT NULL THEN
    PERFORM ludy_kernel.conversation_stream_hint_batch('conversation_message', v_p_orgs, v_p_ids, v_p_audiences, v_p_channels);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_stream_hint_insert()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant, ludy_definer_einvoice, ludy_auth_reader, ludy_prober, ludy_reporter;

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_stream_hint_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_orgs uuid[];
  v_ids uuid[];
  v_audiences text[];
  v_channels uuid[];
BEGIN
  -- Named ('conversation', 'id'); ludy_stream is the channel (discovered by stream-legal-entity invariant).
  IF TG_LEVEL <> 'STATEMENT' OR TG_OP <> 'UPDATE' OR TG_NARGS <> 2 OR TG_ARGV[0] <> 'conversation' OR TG_ARGV[1] <> 'id' THEN
    RAISE EXCEPTION 'STREAM_HINT_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT
    pg_catalog.array_agg(x.org_id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.audience ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.channel_id ORDER BY x.org_id, x.audience, x.channel_id, x.id)
  INTO v_orgs, v_ids, v_audiences, v_channels
  FROM (
    SELECT d.org_id, d.id, d.audience, d.channel_id,
           pg_catalog.row_number() OVER (PARTITION BY d.org_id, d.audience, d.channel_id ORDER BY d.id) AS rn
    FROM (
      SELECT DISTINCT u.org_id, u.id, u.audience, u.channel_id
      FROM (
        SELECT n.org_id, n.id,
               CASE WHEN n.kind = 'comment_thread' THEN 'pub' ELSE 'priv' END AS audience,
               n.channel_connection_id AS channel_id
        FROM new_rows n
        LEFT JOIN old_rows o ON o.org_id = n.org_id AND o.id = n.id
        WHERE n.org_id IS NOT NULL AND n.id IS NOT NULL AND n.channel_connection_id IS NOT NULL
          AND (
            o.id IS NULL
            OR (o.status, o.assignee_user_id, o.last_seq, o.last_inbound_at, o.last_message_at, o.reply_window_until,
                o.resolved_at, o.identity_id, o.party_id, o.party_linked_by, o.sender_unverified, o.intent, o.subject,
                o.marketplace_order_no, o.lead_form_name, o.lead_ad_name, o.channel_connection_id, o.kind)
              IS DISTINCT FROM
               (n.status, n.assignee_user_id, n.last_seq, n.last_inbound_at, n.last_message_at, n.reply_window_until,
                n.resolved_at, n.identity_id, n.party_id, n.party_linked_by, n.sender_unverified, n.intent, n.subject,
                n.marketplace_order_no, n.lead_form_name, n.lead_ad_name, n.channel_connection_id, n.kind)
          )
        UNION ALL
        -- Also notify the previous audience/channel when kind or channel_connection_id changes so losing streams drop it.
        SELECT o.org_id, o.id,
               CASE WHEN o.kind = 'comment_thread' THEN 'pub' ELSE 'priv' END AS audience,
               o.channel_connection_id AS channel_id
        FROM new_rows n
        JOIN old_rows o ON o.org_id = n.org_id AND o.id = n.id
        WHERE o.org_id IS NOT NULL AND o.id IS NOT NULL AND o.channel_connection_id IS NOT NULL
          AND (o.kind, o.channel_connection_id) IS DISTINCT FROM (n.kind, n.channel_connection_id)
      ) u
    ) d
  ) x
  WHERE x.rn <= 21;
  IF v_orgs IS NOT NULL THEN
    PERFORM ludy_kernel.conversation_stream_hint_batch('conversation', v_orgs, v_ids, v_audiences, v_channels);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_stream_hint_update()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant, ludy_definer_einvoice, ludy_auth_reader, ludy_prober, ludy_reporter;

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_stream_hint_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_orgs uuid[];
  v_ids uuid[];
  v_audiences text[];
  v_channels uuid[];
BEGIN
  -- Named ('conversation', 'id'); ludy_stream is the channel (discovered by stream-legal-entity invariant).
  IF TG_LEVEL <> 'STATEMENT' OR TG_OP <> 'DELETE' OR TG_NARGS <> 2 OR TG_ARGV[0] <> 'conversation' OR TG_ARGV[1] <> 'id' THEN
    RAISE EXCEPTION 'STREAM_HINT_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT
    pg_catalog.array_agg(x.org_id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.audience ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.channel_id ORDER BY x.org_id, x.audience, x.channel_id, x.id)
  INTO v_orgs, v_ids, v_audiences, v_channels
  FROM (
    SELECT d.org_id, d.id, d.audience, d.channel_id,
           pg_catalog.row_number() OVER (PARTITION BY d.org_id, d.audience, d.channel_id ORDER BY d.id) AS rn
    FROM (
      SELECT DISTINCT o.org_id, o.id,
             CASE WHEN o.kind = 'comment_thread' THEN 'pub' ELSE 'priv' END AS audience,
             o.channel_connection_id AS channel_id
      FROM old_rows o
      WHERE o.org_id IS NOT NULL AND o.id IS NOT NULL AND o.channel_connection_id IS NOT NULL
    ) d
  ) x
  WHERE x.rn <= 21;
  IF v_orgs IS NOT NULL THEN
    PERFORM ludy_kernel.conversation_stream_hint_batch('conversation', v_orgs, v_ids, v_audiences, v_channels);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_stream_hint_delete()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant, ludy_definer_einvoice, ludy_auth_reader, ludy_prober, ludy_reporter;

DROP TRIGGER IF EXISTS stream_hint_insert ON ludy_kernel.conversation;
CREATE TRIGGER stream_hint_insert AFTER INSERT ON ludy_kernel.conversation
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION ludy_kernel.conversation_stream_hint_insert('conversation', 'id');

DROP TRIGGER IF EXISTS stream_hint_update ON ludy_kernel.conversation;
CREATE TRIGGER stream_hint_update AFTER UPDATE ON ludy_kernel.conversation
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION ludy_kernel.conversation_stream_hint_update('conversation', 'id');

DROP TRIGGER IF EXISTS stream_hint_delete ON ludy_kernel.conversation;
CREATE TRIGGER stream_hint_delete AFTER DELETE ON ludy_kernel.conversation
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION ludy_kernel.conversation_stream_hint_delete('conversation', 'id');

-- ---------------------------------------------------------------------------------------------------------------------
-- ludy_kernel.conversation_message triggers (INSERT -> conversation, UPDATE/DELETE -> conversation_message)
-- ---------------------------------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_message_stream_hint_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_orgs uuid[];
  v_ids uuid[];
  v_audiences text[];
  v_channels uuid[];
BEGIN
  -- Named ('conversation', 'conversation_id'); ludy_stream is the channel (discovered by stream-legal-entity invariant).
  IF TG_LEVEL <> 'STATEMENT' OR TG_OP <> 'INSERT' OR TG_NARGS <> 2 OR TG_ARGV[0] <> 'conversation' OR TG_ARGV[1] <> 'conversation_id' THEN
    RAISE EXCEPTION 'STREAM_HINT_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT
    pg_catalog.array_agg(x.org_id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.audience ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.channel_id ORDER BY x.org_id, x.audience, x.channel_id, x.id)
  INTO v_orgs, v_ids, v_audiences, v_channels
  FROM (
    SELECT d.org_id, d.id, d.audience, d.channel_id,
           pg_catalog.row_number() OVER (PARTITION BY d.org_id, d.audience, d.channel_id ORDER BY d.id) AS rn
    FROM (
      SELECT DISTINCT n.org_id, n.conversation_id AS id,
             CASE WHEN n.kind = 'comment_thread' THEN 'pub' ELSE 'priv' END AS audience,
             n.channel_connection_id AS channel_id
      FROM new_rows n
      WHERE n.org_id IS NOT NULL AND n.conversation_id IS NOT NULL AND n.channel_connection_id IS NOT NULL
    ) d
  ) x
  WHERE x.rn <= 21;
  IF v_orgs IS NOT NULL THEN
    PERFORM ludy_kernel.conversation_stream_hint_batch('conversation', v_orgs, v_ids, v_audiences, v_channels);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_message_stream_hint_insert()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant, ludy_definer_einvoice, ludy_auth_reader, ludy_prober, ludy_reporter;

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_message_stream_hint_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_orgs uuid[];
  v_ids uuid[];
  v_audiences text[];
  v_channels uuid[];
BEGIN
  -- Named ('conversation_message', 'conversation_id'); ludy_stream is the channel (discovered by stream-legal-entity invariant).
  IF TG_LEVEL <> 'STATEMENT' OR TG_OP <> 'UPDATE' OR TG_NARGS <> 2 OR TG_ARGV[0] <> 'conversation_message' OR TG_ARGV[1] <> 'conversation_id' THEN
    RAISE EXCEPTION 'STREAM_HINT_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT
    pg_catalog.array_agg(x.org_id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.audience ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.channel_id ORDER BY x.org_id, x.audience, x.channel_id, x.id)
  INTO v_orgs, v_ids, v_audiences, v_channels
  FROM (
    SELECT d.org_id, d.id, d.audience, d.channel_id,
           pg_catalog.row_number() OVER (PARTITION BY d.org_id, d.audience, d.channel_id ORDER BY d.id) AS rn
    FROM (
      SELECT DISTINCT n.org_id, n.conversation_id AS id,
             CASE WHEN n.kind = 'comment_thread' THEN 'pub' ELSE 'priv' END AS audience,
             n.channel_connection_id AS channel_id
      FROM new_rows n
      LEFT JOIN old_rows o ON o.org_id = n.org_id AND o.id = n.id
      WHERE n.org_id IS NOT NULL AND n.conversation_id IS NOT NULL AND n.channel_connection_id IS NOT NULL
        AND (
          o.id IS NULL
          OR (o.conversation_id, o.body, o.attachments, o.send_state, o.send_error_code, o.hidden_at, o.hide_request,
              o.hide_error_code, o.hide_uncertain, o.hide_rejected, o.platform_removed_at, o.external_message_id)
            IS DISTINCT FROM
             (n.conversation_id, n.body, n.attachments, n.send_state, n.send_error_code, n.hidden_at, n.hide_request,
              n.hide_error_code, n.hide_uncertain, n.hide_rejected, n.platform_removed_at, n.external_message_id)
        )
    ) d
  ) x
  WHERE x.rn <= 21;
  IF v_orgs IS NOT NULL THEN
    PERFORM ludy_kernel.conversation_stream_hint_batch('conversation_message', v_orgs, v_ids, v_audiences, v_channels);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_message_stream_hint_update()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant, ludy_definer_einvoice, ludy_auth_reader, ludy_prober, ludy_reporter;

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_message_stream_hint_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_orgs uuid[];
  v_ids uuid[];
  v_audiences text[];
  v_channels uuid[];
BEGIN
  -- Named ('conversation_message', 'conversation_id'); ludy_stream is the channel (discovered by stream-legal-entity invariant).
  IF TG_LEVEL <> 'STATEMENT' OR TG_OP <> 'DELETE' OR TG_NARGS <> 2 OR TG_ARGV[0] <> 'conversation_message' OR TG_ARGV[1] <> 'conversation_id' THEN
    RAISE EXCEPTION 'STREAM_HINT_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT
    pg_catalog.array_agg(x.org_id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.audience ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.channel_id ORDER BY x.org_id, x.audience, x.channel_id, x.id)
  INTO v_orgs, v_ids, v_audiences, v_channels
  FROM (
    SELECT d.org_id, d.id, d.audience, d.channel_id,
           pg_catalog.row_number() OVER (PARTITION BY d.org_id, d.audience, d.channel_id ORDER BY d.id) AS rn
    FROM (
      SELECT DISTINCT o.org_id, o.conversation_id AS id,
             CASE WHEN o.kind = 'comment_thread' THEN 'pub' ELSE 'priv' END AS audience,
             o.channel_connection_id AS channel_id
      FROM old_rows o
      WHERE o.org_id IS NOT NULL AND o.conversation_id IS NOT NULL AND o.channel_connection_id IS NOT NULL
    ) d
  ) x
  WHERE x.rn <= 21;
  IF v_orgs IS NOT NULL THEN
    PERFORM ludy_kernel.conversation_stream_hint_batch('conversation_message', v_orgs, v_ids, v_audiences, v_channels);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_message_stream_hint_delete()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant, ludy_definer_einvoice, ludy_auth_reader, ludy_prober, ludy_reporter;

DROP TRIGGER IF EXISTS stream_hint_insert ON ludy_kernel.conversation_message;
CREATE TRIGGER stream_hint_insert AFTER INSERT ON ludy_kernel.conversation_message
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION ludy_kernel.conversation_message_stream_hint_insert('conversation', 'conversation_id');

DROP TRIGGER IF EXISTS stream_hint_update ON ludy_kernel.conversation_message;
CREATE TRIGGER stream_hint_update AFTER UPDATE ON ludy_kernel.conversation_message
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION ludy_kernel.conversation_message_stream_hint_update('conversation_message', 'conversation_id');

DROP TRIGGER IF EXISTS stream_hint_delete ON ludy_kernel.conversation_message;
CREATE TRIGGER stream_hint_delete AFTER DELETE ON ludy_kernel.conversation_message
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION ludy_kernel.conversation_message_stream_hint_delete('conversation_message', 'conversation_id');

-- ---------------------------------------------------------------------------------------------------------------------
-- ludy_kernel.conversation_note trigger (INSERT)
-- ---------------------------------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_note_stream_hint_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_orgs uuid[];
  v_ids uuid[];
  v_audiences text[];
  v_channels uuid[];
BEGIN
  -- Named ('conversation', 'conversation_id'); ludy_stream is the channel (discovered by stream-legal-entity invariant).
  IF TG_LEVEL <> 'STATEMENT' OR TG_OP <> 'INSERT' OR TG_NARGS <> 2 OR TG_ARGV[0] <> 'conversation' OR TG_ARGV[1] <> 'conversation_id' THEN
    RAISE EXCEPTION 'STREAM_HINT_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT
    pg_catalog.array_agg(x.org_id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.audience ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.channel_id ORDER BY x.org_id, x.audience, x.channel_id, x.id)
  INTO v_orgs, v_ids, v_audiences, v_channels
  FROM (
    SELECT d.org_id, d.id, d.audience, d.channel_id,
           pg_catalog.row_number() OVER (PARTITION BY d.org_id, d.audience, d.channel_id ORDER BY d.id) AS rn
    FROM (
      SELECT DISTINCT c.org_id, c.id,
             CASE WHEN c.kind = 'comment_thread' THEN 'pub' ELSE 'priv' END AS audience,
             c.channel_connection_id AS channel_id
      FROM new_rows n
      JOIN ludy_kernel.conversation c ON c.org_id = n.org_id AND c.id = n.conversation_id
      WHERE c.org_id IS NOT NULL AND c.id IS NOT NULL AND c.channel_connection_id IS NOT NULL
    ) d
  ) x
  WHERE x.rn <= 21;
  IF v_orgs IS NOT NULL THEN
    PERFORM ludy_kernel.conversation_stream_hint_batch('conversation', v_orgs, v_ids, v_audiences, v_channels);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_note_stream_hint_insert()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant, ludy_definer_einvoice, ludy_auth_reader, ludy_prober, ludy_reporter;

DROP TRIGGER IF EXISTS stream_hint_insert ON ludy_kernel.conversation_note;
CREATE TRIGGER stream_hint_insert AFTER INSERT ON ludy_kernel.conversation_note
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION ludy_kernel.conversation_note_stream_hint_insert('conversation', 'conversation_id');

-- ---------------------------------------------------------------------------------------------------------------------
-- ludy_kernel.conversation_draft triggers (INSERT, UPDATE)
-- ---------------------------------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_draft_stream_hint_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_orgs uuid[];
  v_ids uuid[];
  v_audiences text[];
  v_channels uuid[];
BEGIN
  -- Named ('conversation', 'conversation_id'); ludy_stream is the channel (discovered by stream-legal-entity invariant).
  IF TG_LEVEL <> 'STATEMENT' OR TG_OP <> 'INSERT' OR TG_NARGS <> 2 OR TG_ARGV[0] <> 'conversation' OR TG_ARGV[1] <> 'conversation_id' THEN
    RAISE EXCEPTION 'STREAM_HINT_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT
    pg_catalog.array_agg(x.org_id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.audience ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.channel_id ORDER BY x.org_id, x.audience, x.channel_id, x.id)
  INTO v_orgs, v_ids, v_audiences, v_channels
  FROM (
    SELECT d.org_id, d.id, d.audience, d.channel_id,
           pg_catalog.row_number() OVER (PARTITION BY d.org_id, d.audience, d.channel_id ORDER BY d.id) AS rn
    FROM (
      SELECT DISTINCT n.org_id, n.conversation_id AS id,
             CASE WHEN n.kind = 'comment_thread' THEN 'pub' ELSE 'priv' END AS audience,
             n.channel_connection_id AS channel_id
      FROM new_rows n
      WHERE n.org_id IS NOT NULL AND n.conversation_id IS NOT NULL AND n.channel_connection_id IS NOT NULL
    ) d
  ) x
  WHERE x.rn <= 21;
  IF v_orgs IS NOT NULL THEN
    PERFORM ludy_kernel.conversation_stream_hint_batch('conversation', v_orgs, v_ids, v_audiences, v_channels);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_draft_stream_hint_insert()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant, ludy_definer_einvoice, ludy_auth_reader, ludy_prober, ludy_reporter;

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_draft_stream_hint_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_orgs uuid[];
  v_ids uuid[];
  v_audiences text[];
  v_channels uuid[];
BEGIN
  -- Named ('conversation', 'conversation_id'); ludy_stream is the channel (discovered by stream-legal-entity invariant).
  IF TG_LEVEL <> 'STATEMENT' OR TG_OP <> 'UPDATE' OR TG_NARGS <> 2 OR TG_ARGV[0] <> 'conversation' OR TG_ARGV[1] <> 'conversation_id' THEN
    RAISE EXCEPTION 'STREAM_HINT_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT
    pg_catalog.array_agg(x.org_id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.audience ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.channel_id ORDER BY x.org_id, x.audience, x.channel_id, x.id)
  INTO v_orgs, v_ids, v_audiences, v_channels
  FROM (
    SELECT d.org_id, d.id, d.audience, d.channel_id,
           pg_catalog.row_number() OVER (PARTITION BY d.org_id, d.audience, d.channel_id ORDER BY d.id) AS rn
    FROM (
      SELECT DISTINCT n.org_id, n.conversation_id AS id,
             CASE WHEN n.kind = 'comment_thread' THEN 'pub' ELSE 'priv' END AS audience,
             n.channel_connection_id AS channel_id
      FROM new_rows n
      LEFT JOIN old_rows o ON o.org_id = n.org_id AND o.id = n.id
      WHERE n.org_id IS NOT NULL AND n.conversation_id IS NOT NULL AND n.channel_connection_id IS NOT NULL
        AND (o.id IS NULL OR (o.state, o.body) IS DISTINCT FROM (n.state, n.body))
    ) d
  ) x
  WHERE x.rn <= 21;
  IF v_orgs IS NOT NULL THEN
    PERFORM ludy_kernel.conversation_stream_hint_batch('conversation', v_orgs, v_ids, v_audiences, v_channels);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_draft_stream_hint_update()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant, ludy_definer_einvoice, ludy_auth_reader, ludy_prober, ludy_reporter;

DROP TRIGGER IF EXISTS stream_hint_insert ON ludy_kernel.conversation_draft;
CREATE TRIGGER stream_hint_insert AFTER INSERT ON ludy_kernel.conversation_draft
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION ludy_kernel.conversation_draft_stream_hint_insert('conversation', 'conversation_id');

DROP TRIGGER IF EXISTS stream_hint_update ON ludy_kernel.conversation_draft;
CREATE TRIGGER stream_hint_update AFTER UPDATE ON ludy_kernel.conversation_draft
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION ludy_kernel.conversation_draft_stream_hint_update('conversation', 'conversation_id');

-- ---------------------------------------------------------------------------------------------------------------------
-- ludy_kernel.conversation_attachment trigger (UPDATE state -> 'stored' -> conversation_message)
-- ---------------------------------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_attachment_stream_hint_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_orgs uuid[];
  v_ids uuid[];
  v_audiences text[];
  v_channels uuid[];
BEGIN
  -- Named ('conversation_message', 'message_id'); ludy_stream is the channel (discovered by stream-legal-entity invariant).
  IF TG_LEVEL <> 'STATEMENT' OR TG_OP <> 'UPDATE' OR TG_NARGS <> 2 OR TG_ARGV[0] <> 'conversation_message' OR TG_ARGV[1] <> 'message_id' THEN
    RAISE EXCEPTION 'STREAM_HINT_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT
    pg_catalog.array_agg(x.org_id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.audience ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.channel_id ORDER BY x.org_id, x.audience, x.channel_id, x.id)
  INTO v_orgs, v_ids, v_audiences, v_channels
  FROM (
    SELECT d.org_id, d.id, d.audience, d.channel_id,
           pg_catalog.row_number() OVER (PARTITION BY d.org_id, d.audience, d.channel_id ORDER BY d.id) AS rn
    FROM (
      SELECT DISTINCT n.org_id, m.conversation_id AS id,
             CASE WHEN n.kind = 'comment_thread' THEN 'pub' ELSE 'priv' END AS audience,
             n.channel_connection_id AS channel_id
      FROM new_rows n
      LEFT JOIN old_rows o ON o.org_id = n.org_id AND o.id = n.id
      JOIN ludy_kernel.conversation_message m ON m.org_id = n.org_id AND m.id = n.message_id
      WHERE n.org_id IS NOT NULL AND m.conversation_id IS NOT NULL AND n.channel_connection_id IS NOT NULL
        AND n.state = 'stored' AND (o.id IS NULL OR o.state IS DISTINCT FROM 'stored')
    ) d
  ) x
  WHERE x.rn <= 21;
  IF v_orgs IS NOT NULL THEN
    PERFORM ludy_kernel.conversation_stream_hint_batch('conversation_message', v_orgs, v_ids, v_audiences, v_channels);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_attachment_stream_hint_update()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant, ludy_definer_einvoice, ludy_auth_reader, ludy_prober, ludy_reporter;

DROP TRIGGER IF EXISTS stream_hint_update ON ludy_kernel.conversation_attachment;
CREATE TRIGGER stream_hint_update AFTER UPDATE ON ludy_kernel.conversation_attachment
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION ludy_kernel.conversation_attachment_stream_hint_update('conversation_message', 'message_id');

-- ---------------------------------------------------------------------------------------------------------------------
-- ludy_kernel.conversation_composing triggers (INSERT, re-activation UPDATE, DELETE)
-- ---------------------------------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_composing_stream_hint_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_orgs uuid[];
  v_ids uuid[];
  v_audiences text[];
  v_channels uuid[];
BEGIN
  -- Named ('conversation', 'conversation_id'); ludy_stream is the channel (discovered by stream-legal-entity invariant).
  IF TG_LEVEL <> 'STATEMENT' OR TG_OP <> 'INSERT' OR TG_NARGS <> 2 OR TG_ARGV[0] <> 'conversation' OR TG_ARGV[1] <> 'conversation_id' THEN
    RAISE EXCEPTION 'STREAM_HINT_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT
    pg_catalog.array_agg(x.org_id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.audience ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.channel_id ORDER BY x.org_id, x.audience, x.channel_id, x.id)
  INTO v_orgs, v_ids, v_audiences, v_channels
  FROM (
    SELECT d.org_id, d.id, d.audience, d.channel_id,
           pg_catalog.row_number() OVER (PARTITION BY d.org_id, d.audience, d.channel_id ORDER BY d.id) AS rn
    FROM (
      SELECT DISTINCT n.org_id, n.conversation_id AS id,
             CASE WHEN n.kind = 'comment_thread' THEN 'pub' ELSE 'priv' END AS audience,
             n.channel_connection_id AS channel_id
      FROM new_rows n
      WHERE n.org_id IS NOT NULL AND n.conversation_id IS NOT NULL AND n.channel_connection_id IS NOT NULL
    ) d
  ) x
  WHERE x.rn <= 21;
  IF v_orgs IS NOT NULL THEN
    PERFORM ludy_kernel.conversation_stream_hint_batch('conversation', v_orgs, v_ids, v_audiences, v_channels);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_composing_stream_hint_insert()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant, ludy_definer_einvoice, ludy_auth_reader, ludy_prober, ludy_reporter;

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_composing_stream_hint_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_orgs uuid[];
  v_ids uuid[];
  v_audiences text[];
  v_channels uuid[];
BEGIN
  -- Named ('conversation', 'conversation_id'); ludy_stream is the channel (discovered by stream-legal-entity invariant).
  IF TG_LEVEL <> 'STATEMENT' OR TG_OP <> 'UPDATE' OR TG_NARGS <> 2 OR TG_ARGV[0] <> 'conversation' OR TG_ARGV[1] <> 'conversation_id' THEN
    RAISE EXCEPTION 'STREAM_HINT_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT
    pg_catalog.array_agg(x.org_id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.audience ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.channel_id ORDER BY x.org_id, x.audience, x.channel_id, x.id)
  INTO v_orgs, v_ids, v_audiences, v_channels
  FROM (
    SELECT d.org_id, d.id, d.audience, d.channel_id,
           pg_catalog.row_number() OVER (PARTITION BY d.org_id, d.audience, d.channel_id ORDER BY d.id) AS rn
    FROM (
      SELECT DISTINCT n.org_id, n.conversation_id AS id,
             CASE WHEN n.kind = 'comment_thread' THEN 'pub' ELSE 'priv' END AS audience,
             n.channel_connection_id AS channel_id
      FROM new_rows n
      LEFT JOIN old_rows o ON o.org_id = n.org_id AND o.id = n.id
      WHERE n.org_id IS NOT NULL AND n.conversation_id IS NOT NULL AND n.channel_connection_id IS NOT NULL
        AND (o.id IS NULL OR (o.expires_at <= pg_catalog.now() AND n.expires_at > pg_catalog.now()))
    ) d
  ) x
  WHERE x.rn <= 21;
  IF v_orgs IS NOT NULL THEN
    PERFORM ludy_kernel.conversation_stream_hint_batch('conversation', v_orgs, v_ids, v_audiences, v_channels);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_composing_stream_hint_update()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant, ludy_definer_einvoice, ludy_auth_reader, ludy_prober, ludy_reporter;

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_composing_stream_hint_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_orgs uuid[];
  v_ids uuid[];
  v_audiences text[];
  v_channels uuid[];
BEGIN
  -- Named ('conversation', 'conversation_id'); ludy_stream is the channel (discovered by stream-legal-entity invariant).
  IF TG_LEVEL <> 'STATEMENT' OR TG_OP <> 'DELETE' OR TG_NARGS <> 2 OR TG_ARGV[0] <> 'conversation' OR TG_ARGV[1] <> 'conversation_id' THEN
    RAISE EXCEPTION 'STREAM_HINT_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT
    pg_catalog.array_agg(x.org_id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.id ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.audience ORDER BY x.org_id, x.audience, x.channel_id, x.id),
    pg_catalog.array_agg(x.channel_id ORDER BY x.org_id, x.audience, x.channel_id, x.id)
  INTO v_orgs, v_ids, v_audiences, v_channels
  FROM (
    SELECT d.org_id, d.id, d.audience, d.channel_id,
           pg_catalog.row_number() OVER (PARTITION BY d.org_id, d.audience, d.channel_id ORDER BY d.id) AS rn
    FROM (
      SELECT DISTINCT o.org_id, o.conversation_id AS id,
             CASE WHEN o.kind = 'comment_thread' THEN 'pub' ELSE 'priv' END AS audience,
             o.channel_connection_id AS channel_id
      FROM old_rows o
      WHERE o.org_id IS NOT NULL AND o.conversation_id IS NOT NULL AND o.channel_connection_id IS NOT NULL
    ) d
  ) x
  WHERE x.rn <= 21;
  IF v_orgs IS NOT NULL THEN
    PERFORM ludy_kernel.conversation_stream_hint_batch('conversation', v_orgs, v_ids, v_audiences, v_channels);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_composing_stream_hint_delete()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant, ludy_definer_einvoice, ludy_auth_reader, ludy_prober, ludy_reporter;

DROP TRIGGER IF EXISTS stream_hint_insert ON ludy_kernel.conversation_composing;
CREATE TRIGGER stream_hint_insert AFTER INSERT ON ludy_kernel.conversation_composing
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION ludy_kernel.conversation_composing_stream_hint_insert('conversation', 'conversation_id');

DROP TRIGGER IF EXISTS stream_hint_update ON ludy_kernel.conversation_composing;
CREATE TRIGGER stream_hint_update AFTER UPDATE ON ludy_kernel.conversation_composing
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION ludy_kernel.conversation_composing_stream_hint_update('conversation', 'conversation_id');

DROP TRIGGER IF EXISTS stream_hint_delete ON ludy_kernel.conversation_composing;
CREATE TRIGGER stream_hint_delete AFTER DELETE ON ludy_kernel.conversation_composing
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION ludy_kernel.conversation_composing_stream_hint_delete('conversation', 'conversation_id');
