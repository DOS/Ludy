-- SPDX-License-Identifier: AGPL-3.0-only
-- Two more readers that must ignore the narrow suppression scope `followup` (#12178: a reply "stop" to a follow-up email), after 20270606100000_ludy_email_signup_ignore_followup_scope.sql:
--   - `ludy_email.api_v1_suppressions_list` (the public Email API v1 `GET /suppressions`): the documented scope enum is `all` or `marketing`, so a `followup` row is left out of the list and its total, and v1 stays as documented;
--   - `ludy_email.opt_in_token_put`: a `followup` row (reason `manual`) must not refuse the double opt-in token of a contact that signs up for marketing.
-- Both are restated whole from their latest definitions (20270605030000_ludy_email_api_v1_3.sql and 20270421050000_ludy_email_consent_followups.sql) with one added condition each (`ms.scope <> 'followup'`);
-- every other line, the grants and the revokes are unchanged.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_email.api_v1_suppressions_list(
  p_key_sha256 text,
  p_scope text,
  p_reason text,
  p_limit integer,
  p_offset integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_scope text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_scope, ''))), '');
  v_reason text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_reason, ''))), '');
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 100);
  v_offset integer := LEAST(GREATEST(COALESCE(p_offset, 0), 0), 5000);
  v_total integer := 0;
  v_suppressions jsonb := '[]'::jsonb;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.scopes,
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'email') AS app_on
  INTO v_ak
  FROM ludy_kernel.api_key ak
  JOIN ludy_kernel.tenant t ON t.org_id = ak.org_id
  WHERE ak.key_sha256 = p_key_sha256
    AND ak.revoked_at IS NULL
    AND (ak.expires_at IS NULL OR ak.expires_at > v_now);

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  IF v_ctx_org IS NOT NULL AND (ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' OR v_ctx_org IS DISTINCT FROM v_ak.org_id) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_ak.tenant_status IS DISTINCT FROM 'active' OR NOT v_ak.app_on THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF NOT ('email:read' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  IF v_scope IS NOT NULL AND v_scope NOT IN ('all', 'marketing') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'scope must be "all" or "marketing"');
  END IF;

  IF v_reason IS NOT NULL AND v_reason NOT IN ('hard_bounce', 'complaint', 'unsubscribe_all', 'manual', 'provider', 'erasure') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid suppression reason filter');
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_total
  FROM ludy_kernel.mail_suppression ms
  WHERE ms.org_id = v_ak.org_id
    AND ms.scope <> 'followup'
    AND ms.lifted_at IS NULL
    AND (v_scope IS NULL OR ms.scope = v_scope)
    AND (v_reason IS NULL OR ms.reason = v_reason);

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', q.id,
        'recipientHashPrefix',
          pg_catalog.left(
            pg_catalog.encode(
              pg_catalog.sha256(
                pg_catalog.convert_to('ludy.email.suppression.v1|' || v_ak.org_id::text || '|' || q.to_hash, 'UTF8')
              ),
              'hex'
            ),
            12
          ) || '...',
        'scope', q.scope,
        'reason', q.reason,
        'createdAt', pg_catalog.to_char(q.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
      ORDER BY q.created_at DESC, q.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_suppressions
  FROM (
    SELECT ms.id, ms.to_hash, ms.scope, ms.reason, ms.created_at
    FROM ludy_kernel.mail_suppression ms
    WHERE ms.org_id = v_ak.org_id
      AND ms.scope <> 'followup'
      AND ms.lifted_at IS NULL
      AND (v_scope IS NULL OR ms.scope = v_scope)
      AND (v_reason IS NULL OR ms.reason = v_reason)
    ORDER BY ms.created_at DESC, ms.id DESC
    LIMIT v_limit
    OFFSET v_offset
  ) q;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'suppressions', v_suppressions,
    'total', v_total,
    'limit', v_limit,
    'offset', v_offset
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_v1_suppressions_list(text, text, text, integer, integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_v1_suppressions_list(text, text, text, integer, integer) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_v1_suppressions_list(text, text, text, integer, integer) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_email.opt_in_token_put(
  p_contact_point_id uuid,
  p_topic_id uuid,
  p_token_sha256 text,
  p_expires_at timestamptz
)
RETURNS void
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor_type text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_mail_id uuid := NULLIF(pg_catalog.current_setting('ludy_email.opt_in_mail_id', true), '')::uuid;
  v_cp_email text;
  v_cp_hash text;
  v_latest_event_id uuid;
  v_latest_action text;
  v_latest_basis text;
  v_latest_created_at timestamptz;
  v_superseded_by_suppression boolean := false;
  v_source text := 'double_opt_in';
  v_version text := 'v1';
  v_now timestamptz := pg_catalog.clock_timestamp();
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF v_actor_type IS DISTINCT FROM 'system' AND NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = v_user AND v_actor_type = 'user' AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'OPT_IN_TOKEN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' OR p_expires_at IS NULL THEN
    RAISE EXCEPTION 'VALIDATION' USING ERRCODE = '22023';
  END IF;
  SELECT cp.value_norm
    INTO v_cp_email
    FROM ludy_kernel.contact_point cp
   WHERE cp.org_id = v_org AND cp.id = p_contact_point_id AND cp.erased_at IS NULL
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CONTACT_POINT_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_email.topic tp
    WHERE tp.org_id = v_org AND tp.id = p_topic_id AND tp.archived_at IS NULL
  ) THEN
    RAISE EXCEPTION 'TOPIC_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  IF v_cp_email IS NOT NULL THEN
    v_cp_hash := ludy_kernel.mail_address_hash(v_cp_email);
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'ludy_kernel.mail_suppression:' || v_org::text || ':b' || ((('x' || pg_catalog.left(v_cp_hash, 2))::bit(8)::int) & 31)::text,
        0
      )
    );
  END IF;

  SELECT ce.id, ce.action, ce.basis, ce.source, COALESCE(NULLIF(pg_catalog.btrim(ce.evidence ->> 'consentTextVersion'), ''), 'v1'), ce.created_at
    INTO v_latest_event_id, v_latest_action, v_latest_basis, v_source, v_version, v_latest_created_at
    FROM ludy_email.consent_event ce
   WHERE ce.org_id = v_org AND ce.contact_point_id = p_contact_point_id AND ce.topic_id = p_topic_id
   ORDER BY ce.created_at DESC, ce.id DESC
   LIMIT 1;

  IF v_cp_hash IS NOT NULL THEN
    SELECT (
      EXISTS (
        SELECT 1
          FROM ludy_kernel.mail_suppression ms
         WHERE ms.org_id = v_org
           AND ms.to_hash = v_cp_hash
           AND ms.scope <> 'followup'
           AND (
             (
               ms.lifted_at IS NULL
               AND (
                 ms.scope = 'all'
                 OR ms.reason IN ('erasure', 'hard_bounce', 'provider', 'manual')
                 OR (v_latest_created_at IS NOT NULL AND ms.created_at >= v_latest_created_at)
               )
             )
             OR (
               v_latest_created_at IS NOT NULL
               AND ms.reason IN ('unsubscribe_all', 'complaint', 'hard_bounce', 'erasure')
               AND ms.created_at >= v_latest_created_at
             )
             OR (
               v_latest_created_at IS NOT NULL
               AND ms.last_unsubscribed_at IS NOT NULL
               AND ms.last_unsubscribed_at >= v_latest_created_at
             )
             OR (
               v_latest_created_at IS NOT NULL
               AND ms.last_blocked_at IS NOT NULL
               AND ms.last_blocked_at >= v_latest_created_at
             )
           )
      )
      OR (
        v_latest_created_at IS NOT NULL
        AND EXISTS (
          SELECT 1
            FROM ludy_kernel.mail_message mm
            JOIN ludy_kernel.mail_event me
              ON me.org_id = mm.org_id
             AND me.message_id = mm.id
           WHERE mm.org_id = v_org
             AND mm.to_hash = v_cp_hash
             AND me.kind IN ('complaint', 'bounce_hard')
             AND GREATEST(me.created_at, me.occurred_at) >= v_latest_created_at
        )
      )
    ) INTO v_superseded_by_suppression;
  END IF;

  IF v_latest_event_id IS NULL
     OR v_latest_action IS DISTINCT FROM 'opt_in'
     OR v_latest_basis IS DISTINCT FROM 'double_opt_in'
     OR v_superseded_by_suppression THEN
    RAISE EXCEPTION 'OPT_IN_SUPERSEDED' USING ERRCODE = 'P0001';
  END IF;

  v_source := ludy_email.normalize_consent_source(v_org, v_source);
  v_version := ludy_email.normalize_consent_text_version(v_org, v_version);
  v_now := pg_catalog.clock_timestamp();

  UPDATE ludy_email.opt_in_token
     SET consumed_at = v_now
   WHERE org_id = v_org
     AND contact_point_id = p_contact_point_id
     AND topic_id = p_topic_id
     AND consumed_at IS NULL
     AND (v_mail_id IS NULL OR mail_id IS DISTINCT FROM v_mail_id)
     AND (v_latest_event_id IS NULL OR consent_event_id IS DISTINCT FROM v_latest_event_id);

  INSERT INTO ludy_email.opt_in_token (org_id, contact_point_id, topic_id, consent_event_id, mail_id, to_hash, token_sha256, source, consent_text_version, expires_at, created_at)
  VALUES (
    v_org,
    p_contact_point_id,
    p_topic_id,
    v_latest_event_id,
    v_mail_id,
    v_cp_hash,
    p_token_sha256,
    v_source,
    v_version,
    p_expires_at,
    v_now
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.opt_in_token_put(uuid, uuid, text, timestamptz)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.opt_in_token_put(uuid, uuid, text, timestamptz) TO ludy_tenant;
