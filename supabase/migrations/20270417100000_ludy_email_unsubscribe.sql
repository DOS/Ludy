-- SPDX-License-Identifier: AGPL-3.0-only
-- Email E6: one-click unsubscribe (RFC 8058), preference page, mailto: worker lookup, token revocation,
-- and PDPL erasure (#543, Email plan 3.8 & 3.11, ADR-0034, ADR-0053). Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_email.unsubscribe_revocation (MACHINERY: definer-only, SHA-256 hash only)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_email.unsubscribe_revocation (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  token_sha256 text NOT NULL CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  contact_point_id uuid,
  mail_id uuid,
  reason text NOT NULL DEFAULT 'manual' CHECK (pg_catalog.length(pg_catalog.btrim(reason)) BETWEEN 1 AND 200),
  revoked_by uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  revoked_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT unsubscribe_revocation_token_uq UNIQUE (org_id, token_sha256),
  CONSTRAINT unsubscribe_revocation_contact_point_fk FOREIGN KEY (org_id, contact_point_id)
    REFERENCES ludy_kernel.contact_point (org_id, id) ON DELETE CASCADE,
  CONSTRAINT unsubscribe_revocation_mail_fk FOREIGN KEY (org_id, mail_id)
    REFERENCES ludy_kernel.mail_message (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS unsubscribe_revocation_contact_point_idx
  ON ludy_email.unsubscribe_revocation (org_id, contact_point_id) WHERE contact_point_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS unsubscribe_revocation_mail_idx
  ON ludy_email.unsubscribe_revocation (org_id, mail_id) WHERE mail_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS unsubscribe_revocation_revoked_by_idx
  ON ludy_email.unsubscribe_revocation (revoked_by) WHERE revoked_by IS NOT NULL;

ALTER TABLE ludy_email.unsubscribe_revocation ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ludy_email.unsubscribe_revocation FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
SELECT ludy_kernel.agent_write_guard_install('ludy_email.unsubscribe_revocation');

-- ---------------------------------------------------------------------------
-- 2. Public page org gate (+ 'unsubscribe' branch, ADR-0053)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.public_page_org(p_kind text, p_key text)
RETURNS uuid
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid;
BEGIN
  IF p_key IS NULL OR pg_catalog.length(p_key) > 128 THEN
    RETURN NULL;
  END IF;
  IF p_kind = 'signup_form' THEN
    IF p_key !~ '^[a-z0-9]([a-z0-9-]{0,58}[a-z0-9])?$' THEN
      RETURN NULL;
    END IF;
    SELECT f.org_id INTO v_org
      FROM ludy_email.signup_form f
      JOIN ludy_email.topic tp ON tp.org_id = f.org_id AND tp.id = f.topic_id AND tp.archived_at IS NULL
      JOIN ludy_kernel.tenant t ON t.org_id = f.org_id AND t.status = 'active'
     WHERE f.slug = p_key
       AND f.enabled
       AND ludy_kernel.org_app_on(t.org_id, 'email');
    RETURN v_org;
  ELSIF p_kind = 'signup_confirm' THEN
    IF p_key !~ '^[0-9a-f]{64}$' THEN
      RETURN NULL;
    END IF;
    SELECT ot.org_id INTO v_org
      FROM ludy_email.opt_in_token ot
      JOIN ludy_kernel.contact_point cp ON cp.org_id = ot.org_id AND cp.id = ot.contact_point_id AND cp.erased_at IS NULL
      JOIN ludy_email.topic tp ON tp.org_id = ot.org_id AND tp.id = ot.topic_id AND tp.archived_at IS NULL
      JOIN ludy_kernel.tenant t ON t.org_id = ot.org_id AND t.status = 'active'
     WHERE ot.token_sha256 = p_key
       AND ot.consumed_at IS NULL
       AND ot.expires_at > pg_catalog.now()
       AND ludy_kernel.org_app_on(t.org_id, 'email');
    RETURN v_org;
  ELSIF p_kind = 'unsubscribe' THEN
    IF p_key !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RETURN NULL;
    END IF;
    SELECT m.org_id INTO v_org
      FROM ludy_kernel.mail_message m
      JOIN ludy_kernel.tenant t ON t.org_id = m.org_id AND t.status = 'active'
     WHERE m.org_id = pg_catalog.split_part(p_key, ':', 1)::uuid
       AND m.id = pg_catalog.split_part(p_key, ':', 2)::uuid
       AND m.stream = 'marketing'
       AND ludy_kernel.org_app_on(t.org_id, 'email');
    RETURN v_org;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_email.public_page_org(text, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.public_page_org(text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 3. Non-PII public unsubscribe & topic preference view/apply definers (ludy_app)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.unsubscribe_view(
  p_org_id uuid,
  p_contact_point_id uuid,
  p_topic_id uuid,
  p_mail_id uuid,
  p_token_sha256 text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org_name text;
  v_topic_name text;
  v_email_norm text;
  v_mail_to_hash text;
  v_mail_payload jsonb;
  v_to_hash text;
  v_suppressed boolean := false;
  v_topics jsonb := '[]'::jsonb;
BEGIN
  IF p_org_id IS NULL OR p_contact_point_id IS NULL OR p_topic_id IS NULL OR p_mail_id IS NULL
     OR p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT t.name, cp.value_norm, tp.name, m.to_hash, m.payload
    INTO v_org_name, v_email_norm, v_topic_name, v_mail_to_hash, v_mail_payload
    FROM ludy_kernel.tenant t
    JOIN ludy_kernel.mail_message m
      ON m.org_id = t.org_id AND m.id = p_mail_id AND m.stream = 'marketing'
    JOIN ludy_kernel.contact_point cp
      ON cp.org_id = t.org_id AND cp.id = p_contact_point_id
     AND cp.kind = 'email' AND cp.erased_at IS NULL AND cp.value_norm IS NOT NULL
    JOIN ludy_email.topic tp
      ON tp.org_id = t.org_id AND tp.id = p_topic_id
   WHERE t.org_id = p_org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'email');

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_mail_payload IS NOT NULL AND (
       (v_mail_payload ? 'contactPointId' AND (v_mail_payload->>'contactPointId') IS DISTINCT FROM p_contact_point_id::text)
    OR (v_mail_payload ? 'topicId' AND (v_mail_payload->>'topicId') IS DISTINCT FROM p_topic_id::text)
  ) THEN
    RETURN NULL;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM ludy_email.unsubscribe_revocation r
     WHERE r.org_id = p_org_id
       AND (r.token_sha256 = p_token_sha256 OR (r.mail_id IS NOT NULL AND r.mail_id = p_mail_id))
  ) THEN
    RETURN NULL;
  END IF;

  v_to_hash := ludy_kernel.mail_address_hash(v_email_norm);
  IF v_to_hash IS DISTINCT FROM v_mail_to_hash THEN
    RETURN NULL;
  END IF;

  v_suppressed := EXISTS (
    SELECT 1
      FROM ludy_kernel.mail_suppression ms
     WHERE ms.org_id = p_org_id
       AND ms.to_hash = v_to_hash
       AND ms.lifted_at IS NULL
  );

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', row_data.id,
        'name', row_data.name,
        'preferenceText', row_data.preference_text,
        'subscribed', (row_data.status = 'subscribed' AND NOT v_suppressed)
      )
      ORDER BY row_data.is_default DESC, row_data.created_at ASC, row_data.id ASC
    ),
    '[]'::jsonb
  )
    INTO v_topics
    FROM (
      SELECT tp.id, tp.name, tp.preference_text, tp.is_default, tp.created_at, COALESCE(s.status, 'unsubscribed') AS status
        FROM ludy_email.topic tp
        LEFT JOIN ludy_email.subscription s
          ON s.org_id = tp.org_id
         AND s.contact_point_id = p_contact_point_id
         AND s.topic_id = tp.id
       WHERE tp.org_id = p_org_id
         AND tp.archived_at IS NULL
       ORDER BY tp.is_default DESC, tp.created_at ASC, tp.id ASC
       LIMIT 200
    ) AS row_data;

  RETURN pg_catalog.jsonb_build_object(
    'orgName', v_org_name,
    'topicId', p_topic_id,
    'topicName', v_topic_name,
    'unsubscribedAll', v_suppressed,
    'canResubscribe', NOT v_suppressed,
    'topics', v_topics
  );
END $$;
REVOKE ALL ON FUNCTION ludy_email.unsubscribe_view(uuid, uuid, uuid, uuid, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.unsubscribe_view(uuid, uuid, uuid, uuid, text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_email.unsubscribe_apply(
  p_org_id uuid,
  p_contact_point_id uuid,
  p_topic_id uuid,
  p_mail_id uuid,
  p_token_sha256 text,
  p_action text,
  p_opt_in_topic_ids uuid[],
  p_opt_out_topic_ids uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_org_name text;
  v_topic_name text;
  v_email_norm text;
  v_mail_to_hash text;
  v_mail_payload jsonb;
  v_to_hash text;
  v_suppressed boolean := false;
  v_target_topic_id uuid;
  v_target_pref_text text;
  v_sub_id uuid;
  v_sub_status text;
  v_event_id uuid;
  v_opt_in_ids uuid[] := COALESCE(p_opt_in_topic_ids, ARRAY[]::uuid[]);
  v_opt_out_ids uuid[] := COALESCE(p_opt_out_topic_ids, ARRAY[]::uuid[]);
  v_topics jsonb := '[]'::jsonb;
  v_audit_changed boolean := false;
  v_sup_inserted integer := 0;
  v_command_id uuid;
BEGIN
  IF p_org_id IS NULL OR p_contact_point_id IS NULL OR p_topic_id IS NULL OR p_mail_id IS NULL
     OR p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$'
     OR p_action IS NULL OR p_action NOT IN ('one_click', 'unsubscribe_all', 'preferences', 'mailto') THEN
    RETURN NULL;
  END IF;

  SELECT t.name, cp.value_norm, tp.name, m.to_hash, m.payload
    INTO v_org_name, v_email_norm, v_topic_name, v_mail_to_hash, v_mail_payload
    FROM ludy_kernel.tenant t
    JOIN ludy_kernel.mail_message m
      ON m.org_id = t.org_id AND m.id = p_mail_id AND m.stream = 'marketing'
    JOIN ludy_kernel.contact_point cp
      ON cp.org_id = t.org_id AND cp.id = p_contact_point_id
     AND cp.kind = 'email' AND cp.erased_at IS NULL AND cp.value_norm IS NOT NULL
    JOIN ludy_email.topic tp
      ON tp.org_id = t.org_id AND tp.id = p_topic_id
   WHERE t.org_id = p_org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'email')
   FOR UPDATE OF cp;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_mail_payload IS NOT NULL AND (
       (v_mail_payload ? 'contactPointId' AND (v_mail_payload->>'contactPointId') IS DISTINCT FROM p_contact_point_id::text)
    OR (v_mail_payload ? 'topicId' AND (v_mail_payload->>'topicId') IS DISTINCT FROM p_topic_id::text)
  ) THEN
    RETURN NULL;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM ludy_email.unsubscribe_revocation r
     WHERE r.org_id = p_org_id
       AND (r.token_sha256 = p_token_sha256 OR (r.mail_id IS NOT NULL AND r.mail_id = p_mail_id))
  ) THEN
    RETURN NULL;
  END IF;

  v_to_hash := ludy_kernel.mail_address_hash(v_email_norm);
  IF v_to_hash IS DISTINCT FROM v_mail_to_hash THEN
    RETURN NULL;
  END IF;

  IF p_action IN ('one_click', 'mailto') THEN
    SELECT s.id, s.status INTO v_sub_id, v_sub_status
      FROM ludy_email.subscription s
     WHERE s.org_id = p_org_id AND s.contact_point_id = p_contact_point_id AND s.topic_id = p_topic_id
     FOR UPDATE;
    IF v_sub_id IS NULL OR v_sub_status IS DISTINCT FROM 'unsubscribed' THEN
      INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
      VALUES (
        p_org_id,
        p_contact_point_id,
        p_topic_id,
        'opt_out',
        'api',
        CASE WHEN p_action = 'mailto' THEN 'unsubscribe:mailto' ELSE 'unsubscribe:one_click' END,
        pg_catalog.jsonb_build_object('mailId', p_mail_id),
        v_now
      )
      RETURNING id INTO v_event_id;

      IF v_sub_id IS NULL THEN
        INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
        VALUES (p_org_id, p_contact_point_id, p_topic_id, 'unsubscribed', v_event_id, v_now, v_now);
      ELSE
        UPDATE ludy_email.subscription
           SET status = 'unsubscribed', latest_event_id = v_event_id, updated_at = v_now
         WHERE org_id = p_org_id AND id = v_sub_id;
      END IF;
      v_audit_changed := true;
    END IF;
  ELSIF p_action = 'unsubscribe_all' THEN
    FOR v_target_topic_id IN
      SELECT DISTINCT tp_id FROM (
        SELECT s.topic_id AS tp_id
          FROM ludy_email.subscription s
         WHERE s.org_id = p_org_id AND s.contact_point_id = p_contact_point_id AND s.status IS DISTINCT FROM 'unsubscribed'
        UNION ALL
        SELECT p_topic_id AS tp_id
      ) AS targets
    LOOP
      SELECT s.id, s.status INTO v_sub_id, v_sub_status
        FROM ludy_email.subscription s
       WHERE s.org_id = p_org_id AND s.contact_point_id = p_contact_point_id AND s.topic_id = v_target_topic_id
       FOR UPDATE;
      IF v_sub_id IS NULL OR v_sub_status IS DISTINCT FROM 'unsubscribed' THEN
        INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
        VALUES (
          p_org_id,
          p_contact_point_id,
          v_target_topic_id,
          'opt_out',
          'form',
          'unsubscribe:all',
          pg_catalog.jsonb_build_object('mailId', p_mail_id),
          v_now
        )
        RETURNING id INTO v_event_id;

        IF v_sub_id IS NULL THEN
          INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
          VALUES (p_org_id, p_contact_point_id, v_target_topic_id, 'unsubscribed', v_event_id, v_now, v_now);
        ELSE
          UPDATE ludy_email.subscription
             SET status = 'unsubscribed', latest_event_id = v_event_id, updated_at = v_now
           WHERE org_id = p_org_id AND id = v_sub_id;
        END IF;
        v_audit_changed := true;
      END IF;
    END LOOP;

    INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason, source_message_id)
    VALUES (p_org_id, v_to_hash, 'marketing', 'unsubscribe_all', p_mail_id)
    ON CONFLICT (org_id, to_hash, scope) WHERE lifted_at IS NULL DO NOTHING;
    GET DIAGNOSTICS v_sup_inserted = ROW_COUNT;
    IF v_sup_inserted > 0 THEN
      v_audit_changed := true;
    END IF;
  ELSIF p_action = 'preferences' THEN
    FOR v_target_topic_id IN
      SELECT tp.id
        FROM ludy_email.topic tp
       WHERE tp.org_id = p_org_id
         AND tp.id = ANY (v_opt_out_ids)
    LOOP
      SELECT s.id, s.status INTO v_sub_id, v_sub_status
        FROM ludy_email.subscription s
       WHERE s.org_id = p_org_id AND s.contact_point_id = p_contact_point_id AND s.topic_id = v_target_topic_id
       FOR UPDATE;
      IF (v_sub_id IS NOT NULL AND v_sub_status IS DISTINCT FROM 'unsubscribed') OR (v_sub_id IS NULL AND v_target_topic_id = p_topic_id) THEN
        INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
        VALUES (
          p_org_id,
          p_contact_point_id,
          v_target_topic_id,
          'opt_out',
          'form',
          'unsubscribe:preferences',
          pg_catalog.jsonb_build_object('mailId', p_mail_id),
          v_now
        )
        RETURNING id INTO v_event_id;

        IF v_sub_id IS NULL THEN
          INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
          VALUES (p_org_id, p_contact_point_id, v_target_topic_id, 'unsubscribed', v_event_id, v_now, v_now);
        ELSE
          UPDATE ludy_email.subscription
             SET status = 'unsubscribed', latest_event_id = v_event_id, updated_at = v_now
           WHERE org_id = p_org_id AND id = v_sub_id;
        END IF;
        v_audit_changed := true;
      END IF;
    END LOOP;

    -- Do not lift or bypass an active complaint, erasure, hard_bounce, manual, or unsubscribe_all suppression via preference toggles.
    IF NOT EXISTS (
      SELECT 1
        FROM ludy_kernel.mail_suppression ms
       WHERE ms.org_id = p_org_id
         AND ms.to_hash = v_to_hash
         AND ms.lifted_at IS NULL
    ) THEN
      FOR v_target_topic_id, v_target_pref_text IN
        SELECT tp.id, COALESCE(tp.preference_text, '')
          FROM ludy_email.topic tp
         WHERE tp.org_id = p_org_id
           AND tp.archived_at IS NULL
           AND tp.id = ANY (v_opt_in_ids)
           AND NOT (tp.id = ANY (v_opt_out_ids))
      LOOP
        SELECT s.id, s.status INTO v_sub_id, v_sub_status
          FROM ludy_email.subscription s
         WHERE s.org_id = p_org_id AND s.contact_point_id = p_contact_point_id AND s.topic_id = v_target_topic_id
         FOR UPDATE;
        IF v_sub_id IS NULL OR v_sub_status IS DISTINCT FROM 'subscribed' THEN
          INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
          VALUES (
            p_org_id,
            p_contact_point_id,
            v_target_topic_id,
            'opt_in',
            'form',
            'unsubscribe:preferences',
            pg_catalog.jsonb_build_object(
              'mailId', p_mail_id,
              'preferenceText', v_target_pref_text,
              'preferenceTextSha256', pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_target_pref_text, 'UTF8')), 'hex')
            ),
            v_now
          )
          RETURNING id INTO v_event_id;

          IF v_sub_id IS NULL THEN
            INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
            VALUES (p_org_id, p_contact_point_id, v_target_topic_id, 'subscribed', v_event_id, v_now, v_now);
          ELSE
            UPDATE ludy_email.subscription
               SET status = 'subscribed', latest_event_id = v_event_id, updated_at = v_now
             WHERE org_id = p_org_id AND id = v_sub_id;
          END IF;
          v_audit_changed := true;
        END IF;
      END LOOP;
    END IF;
  END IF;

  IF v_audit_changed THEN
    v_command_id := pg_catalog.gen_random_uuid();
    INSERT INTO ludy_kernel.audit_event (
      org_id,
      occurred_at,
      actor_type,
      actor_id,
      command,
      command_id,
      outcome,
      target_type,
      target_id,
      input_sha256,
      detail
    ) VALUES (
      p_org_id,
      v_now,
      'system',
      NULL,
      'email.unsubscribe.apply',
      v_command_id,
      'ok',
      'email.subscription',
      p_contact_point_id,
      pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_mail_id::text || ':' || p_action || ':' || p_token_sha256, 'UTF8')), 'hex'),
      pg_catalog.jsonb_build_object('action', p_action, 'mailId', p_mail_id, 'topicId', p_topic_id)
    );
  END IF;

  v_suppressed := EXISTS (
    SELECT 1
      FROM ludy_kernel.mail_suppression ms
     WHERE ms.org_id = p_org_id
       AND ms.to_hash = v_to_hash
       AND ms.lifted_at IS NULL
  );

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', row_data.id,
        'name', row_data.name,
        'preferenceText', row_data.preference_text,
        'subscribed', (row_data.status = 'subscribed' AND NOT v_suppressed)
      )
      ORDER BY row_data.is_default DESC, row_data.created_at ASC, row_data.id ASC
    ),
    '[]'::jsonb
  )
    INTO v_topics
    FROM (
      SELECT tp.id, tp.name, tp.preference_text, tp.is_default, tp.created_at, COALESCE(s.status, 'unsubscribed') AS status
        FROM ludy_email.topic tp
        LEFT JOIN ludy_email.subscription s
          ON s.org_id = tp.org_id
         AND s.contact_point_id = p_contact_point_id
         AND s.topic_id = tp.id
       WHERE tp.org_id = p_org_id
         AND tp.archived_at IS NULL
       ORDER BY tp.is_default DESC, tp.created_at ASC, tp.id ASC
       LIMIT 200
    ) AS row_data;

  RETURN pg_catalog.jsonb_build_object(
    'action', p_action,
    'orgName', v_org_name,
    'topicId', p_topic_id,
    'topicName', v_topic_name,
    'unsubscribedAll', v_suppressed,
    'canResubscribe', NOT v_suppressed,
    'topics', v_topics
  );
END $$;
REVOKE ALL ON FUNCTION ludy_email.unsubscribe_apply(uuid, uuid, uuid, uuid, text, text, uuid[], uuid[])
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.unsubscribe_apply(uuid, uuid, uuid, uuid, text, text, uuid[], uuid[]) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 4. Sealed-context token revocation & PDPL erasure definers (ludy_tenant)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.unsubscribe_token_revoke(
  p_token_sha256 text,
  p_contact_point_id uuid,
  p_mail_id uuid,
  p_reason text
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor_type text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_reason text := COALESCE(NULLIF(pg_catalog.btrim(p_reason), ''), 'manual');
BEGIN
  IF v_org IS NULL OR v_actor_type IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT ludy_kernel.org_app_on(v_org, 'email') THEN
    RAISE EXCEPTION 'MODULE_OFF' USING ERRCODE = '42501';
  END IF;
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_TOKEN_HASH' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.length(v_reason) > 200 THEN
    v_reason := pg_catalog.left(v_reason, 200);
  END IF;
  IF p_contact_point_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM ludy_kernel.contact_point cp WHERE cp.org_id = v_org AND cp.id = p_contact_point_id
  ) THEN
    RAISE EXCEPTION 'CONTACT_POINT_NOT_FOUND' USING ERRCODE = '23503';
  END IF;
  IF p_mail_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM ludy_kernel.mail_message m WHERE m.org_id = v_org AND m.id = p_mail_id
  ) THEN
    RAISE EXCEPTION 'MAIL_NOT_FOUND' USING ERRCODE = '23503';
  END IF;

  INSERT INTO ludy_email.unsubscribe_revocation (org_id, token_sha256, contact_point_id, mail_id, reason, revoked_by)
  VALUES (v_org, p_token_sha256, p_contact_point_id, p_mail_id, v_reason, v_user)
  ON CONFLICT (org_id, token_sha256) DO NOTHING;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION ludy_email.unsubscribe_token_revoke(text, uuid, uuid, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.unsubscribe_token_revoke(text, uuid, uuid, text) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_email.personal_data_erase_unsubscribe_revocations(p_contact_point_ids uuid[])
RETURNS integer
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor_type text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_deleted integer := 0;
BEGIN
  IF v_org IS NULL OR v_actor_type IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = v_user AND m.role = 'owner'
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_contact_point_ids IS NULL OR pg_catalog.cardinality(p_contact_point_ids) = 0 THEN
    RETURN 0;
  END IF;
  DELETE FROM ludy_email.unsubscribe_revocation ur
   WHERE ur.org_id = v_org
     AND ur.contact_point_id = ANY (p_contact_point_ids);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END $$;
REVOKE ALL ON FUNCTION ludy_email.personal_data_erase_unsubscribe_revocations(uuid[])
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.personal_data_erase_unsubscribe_revocations(uuid[]) TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 5. Worker-only mailto:unsubscribe+<token>@INBOUND_DOMAIN resolver (ludy_worker)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.unsubscribe_token_resolve_mail(
  p_mail_id uuid,
  p_token_sha256 text
)
RETURNS TABLE (org_id uuid, contact_point_id uuid, topic_id uuid)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid;
  v_mail_to_hash text;
  v_cp_raw text;
  v_tp_raw text;
  v_cp_id uuid;
  v_tp_id uuid;
  v_uuid_re text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
BEGIN
  IF p_mail_id IS NULL OR p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;

  SELECT m.org_id, m.to_hash, m.payload->>'contactPointId', m.payload->>'topicId'
    INTO v_org, v_mail_to_hash, v_cp_raw, v_tp_raw
    FROM ludy_kernel.mail_message m
    JOIN ludy_kernel.tenant t ON t.org_id = m.org_id AND t.status = 'active'
   WHERE m.id = p_mail_id
     AND m.stream = 'marketing'
     AND ludy_kernel.org_app_on(t.org_id, 'email');

  IF NOT FOUND OR v_cp_raw IS NULL OR v_tp_raw IS NULL
     OR pg_catalog.lower(v_cp_raw) !~ v_uuid_re
     OR pg_catalog.lower(v_tp_raw) !~ v_uuid_re THEN
    RETURN;
  END IF;

  v_cp_id := v_cp_raw::uuid;
  v_tp_id := v_tp_raw::uuid;

  IF NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.contact_point cp
      JOIN ludy_email.topic tp ON tp.org_id = cp.org_id AND tp.id = v_tp_id
     WHERE cp.org_id = v_org
       AND cp.id = v_cp_id
       AND cp.kind = 'email'
       AND cp.erased_at IS NULL
       AND cp.value_norm IS NOT NULL
       AND ludy_kernel.mail_address_hash(cp.value_norm) = v_mail_to_hash
  ) THEN
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM ludy_email.unsubscribe_revocation r
     WHERE r.org_id = v_org
       AND (r.token_sha256 = p_token_sha256 OR (r.mail_id IS NOT NULL AND r.mail_id = p_mail_id))
  ) THEN
    RETURN;
  END IF;

  org_id := v_org;
  contact_point_id := v_cp_id;
  topic_id := v_tp_id;
  RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION ludy_email.unsubscribe_token_resolve_mail(uuid, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.unsubscribe_token_resolve_mail(uuid, text) TO ludy_worker;
