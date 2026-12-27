-- SPDX-License-Identifier: AGPL-3.0-only
-- The Email module's marketing readers honour the suppression scope (#12195, after #12178 and 20270606100000, 20270606110000): a live row of the narrow scope `followup` (a reply "stop" to a follow-up email) is no bar to a campaign, a
-- sequence, a double opt-in or the public unsubscribe page. Five more database readers are restated whole from their latest definitions with the added condition `ms.scope <> 'followup'` (so any scope not known here still blocks):
--   - `ludy_email.unsubscribe_view` (20270418020000): the public unsubscribe page, which says whether the address is suppressed;
--   - `ludy_email.unsubscribe_apply` (20270603030000): the page's preference toggles (two reads: the check that stops a toggle from lifting a block, and the answer's `unsubscribedAll`);
--   - `ludy_email.sequence_subscription_sync` (20270525220000): the trigger that enrolls a contact into a topic-subscribed sequence;
--   - `ludy_email.api_v1_sequence_enroll` (20270602220000) and `ludy_email.api_v1_subscription_record` (20270603030000): the public Email API v1 enroll and the opt-in record.
-- Every other line, the grants and the revokes are unchanged; every function sets `search_path = pg_catalog, pg_temp`. Idempotent (CREATE OR REPLACE, the grants repeated).
SET LOCAL lock_timeout = '2s';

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

  IF v_mail_payload IS NULL
     OR (v_mail_payload->>'contactPointId') IS DISTINCT FROM p_contact_point_id::text
     OR (v_mail_payload->>'topicId') IS DISTINCT FROM p_topic_id::text THEN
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
       AND ms.scope <> 'followup'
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
  v_checked_opt_in_ids uuid[] := ARRAY[]::uuid[];
  v_expected_prefs_version text;
  v_actual_prefs_version text;
  v_topics jsonb := '[]'::jsonb;
  v_audit_changed boolean := false;
  v_sup_inserted integer := 0;
  v_sup_ts timestamptz;
  v_command_id uuid;
BEGIN
  IF p_org_id IS NULL OR p_contact_point_id IS NULL OR p_topic_id IS NULL OR p_mail_id IS NULL
     OR p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$'
     OR p_action IS NULL OR p_action NOT IN ('one_click', 'unsubscribe_all', 'preferences', 'mailto') THEN
    RETURN NULL;
  END IF;

  IF p_action = 'preferences' THEN
    -- Acquire shared per-org topic lock before contact_point FOR UPDATE to preserve topic -> cp order
    -- against emailTopicUpdate/signup_form_submit without blocking concurrent preference saves.
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended('ludy_email.topic:' || p_org_id::text, 0)
    );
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

  IF v_mail_payload IS NULL
     OR (v_mail_payload->>'contactPointId') IS DISTINCT FROM p_contact_point_id::text
     OR (v_mail_payload->>'topicId') IS DISTINCT FROM p_topic_id::text THEN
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
      PERFORM ludy_email.webhook_enqueue_internal(p_org_id, 'email.unsubscribed', NULL, NULL, v_now, p_contact_point_id, p_topic_id);
      v_audit_changed := true;
    END IF;

    UPDATE ludy_email.opt_in_token
       SET consumed_at = v_now
     WHERE org_id = p_org_id
       AND contact_point_id = p_contact_point_id
       AND topic_id = p_topic_id
       AND consumed_at IS NULL;
  ELSIF p_action = 'unsubscribe_all' THEN
    -- Serialize shared-address unsubscribe_all before writing any consent_event/opt_in_token rows so
    -- two concurrent calls on sibling contact_points sharing value_norm cannot deadlock.
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'ludy_kernel.mail_suppression:' || p_org_id::text || ':b' || ((('x' || pg_catalog.left(v_to_hash, 2))::bit(8)::int) & 31)::text,
        0
      )
    );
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
        PERFORM ludy_email.webhook_enqueue_internal(p_org_id, 'email.unsubscribed', NULL, NULL, v_now, p_contact_point_id, v_target_topic_id);
        v_audit_changed := true;
      END IF;
    END LOOP;

    UPDATE ludy_email.opt_in_token ot
       SET consumed_at = v_now
     WHERE ot.org_id = p_org_id
       AND ot.consumed_at IS NULL
       AND (
         ot.contact_point_id = p_contact_point_id
         OR ot.to_hash = v_to_hash
         OR (
           ot.to_hash IS NULL
           AND ot.expires_at > v_now
           AND EXISTS (
             SELECT 1
               FROM ludy_kernel.contact_point cp2
              WHERE cp2.org_id = ot.org_id
                AND cp2.id = ot.contact_point_id
                AND cp2.value_norm IS NOT NULL
                AND ludy_kernel.mail_address_hash(cp2.value_norm) = v_to_hash
           )
         )
       );

    v_sup_ts := pg_catalog.clock_timestamp();
    INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason, source_message_id, created_at, last_unsubscribed_at)
    VALUES (p_org_id, v_to_hash, 'marketing', 'unsubscribe_all', p_mail_id, v_sup_ts, v_sup_ts)
    ON CONFLICT (org_id, to_hash, scope) WHERE lifted_at IS NULL DO UPDATE
      SET last_unsubscribed_at = GREATEST(
        COALESCE(ludy_kernel.mail_suppression.last_unsubscribed_at, ludy_kernel.mail_suppression.created_at),
        EXCLUDED.last_unsubscribed_at
      );
    GET DIAGNOSTICS v_sup_inserted = ROW_COUNT;
    IF v_sup_inserted > 0 THEN
      v_audit_changed := true;
    END IF;
  ELSIF p_action = 'preferences' THEN
    v_expected_prefs_version := NULLIF(pg_catalog.current_setting('ludy_email.expected_prefs_version', true), '');
    IF v_expected_prefs_version IS NOT NULL THEN
      SELECT pg_catalog.substr(
               pg_catalog.encode(
                 pg_catalog.sha256(
                   COALESCE(
                     (
                       SELECT pg_catalog.string_agg(
                                pg_catalog.convert_to(t_row.id::text, 'UTF8')
                                || '\x00'::bytea
                                || pg_catalog.convert_to(t_row.name, 'UTF8')
                                || '\x00'::bytea
                                || pg_catalog.convert_to(t_row.preference_text, 'UTF8')
                                || '\x0a'::bytea,
                                ''::bytea
                                ORDER BY t_row.id::text COLLATE "C"
                              )
                         FROM (
                           SELECT tp.id, tp.name, tp.preference_text
                             FROM ludy_email.topic tp
                            WHERE tp.org_id = p_org_id
                              AND tp.archived_at IS NULL
                            ORDER BY tp.is_default DESC, tp.created_at ASC, tp.id ASC
                            LIMIT 200
                            FOR SHARE
                         ) AS t_row
                     ),
                     ''::bytea
                   )
                 ),
                 'hex'
               ),
               1,
               32
             )
        INTO v_actual_prefs_version;
      IF v_expected_prefs_version IS DISTINCT FROM v_actual_prefs_version THEN
        RAISE EXCEPTION 'PREFS_VERSION_CHANGED' USING ERRCODE = 'P0001';
      END IF;
    END IF;

    FOR v_target_topic_id IN
      SELECT tp.id
        FROM ludy_email.topic tp
       WHERE tp.org_id = p_org_id
         AND tp.id = ANY (v_opt_out_ids)
       ORDER BY tp.id ASC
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
        PERFORM ludy_email.webhook_enqueue_internal(p_org_id, 'email.unsubscribed', NULL, NULL, v_now, p_contact_point_id, v_target_topic_id);
        v_audit_changed := true;
      END IF;
    END LOOP;

    IF pg_catalog.cardinality(v_opt_out_ids) > 0 THEN
      UPDATE ludy_email.opt_in_token
         SET consumed_at = v_now
       WHERE org_id = p_org_id
         AND contact_point_id = p_contact_point_id
         AND topic_id = ANY (v_opt_out_ids)
         AND consumed_at IS NULL;
    END IF;

    -- Do not lift or bypass an active complaint, erasure, hard_bounce, manual, or unsubscribe_all suppression via preference toggles.
    -- A follow-up email stop (scope `followup`, #12178) is none of them (#12195).
    IF NOT EXISTS (
      SELECT 1
        FROM ludy_kernel.mail_suppression ms
       WHERE ms.org_id = p_org_id
         AND ms.to_hash = v_to_hash
         AND ms.scope <> 'followup'
         AND ms.lifted_at IS NULL
    ) THEN
      FOR v_target_topic_id, v_target_pref_text IN
        SELECT tp.id, COALESCE(tp.preference_text, '')
          FROM ludy_email.topic tp
         WHERE tp.org_id = p_org_id
           AND tp.archived_at IS NULL
           AND tp.id = ANY (v_opt_in_ids)
           AND NOT (tp.id = ANY (v_opt_out_ids))
         ORDER BY tp.id ASC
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

        v_checked_opt_in_ids := pg_catalog.array_append(v_checked_opt_in_ids, v_target_topic_id);
      END LOOP;
      IF pg_catalog.cardinality(v_checked_opt_in_ids) > 0 THEN
        UPDATE ludy_email.opt_in_token
           SET consumed_at = v_now
         WHERE org_id = p_org_id
           AND contact_point_id = p_contact_point_id
           AND topic_id = ANY (v_checked_opt_in_ids)
           AND consumed_at IS NULL;
      END IF;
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
       AND ms.scope <> 'followup'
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
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.unsubscribe_apply(uuid, uuid, uuid, uuid, text, text, uuid[], uuid[]) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.unsubscribe_apply(uuid, uuid, uuid, uuid, text, text, uuid[], uuid[]) TO ludy_app;
CREATE OR REPLACE FUNCTION ludy_email.sequence_subscription_sync()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_cur_status text;
  v_email_norm text;
BEGIN
  SELECT s.status
    INTO v_cur_status
    FROM ludy_email.subscription s
   WHERE s.org_id = NEW.org_id
     AND s.id = NEW.id;

  IF v_cur_status = 'subscribed'
     AND NEW.status = 'subscribed'
     AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'subscribed') THEN
    IF NOT ludy_kernel.org_app_on(NEW.org_id, 'email') THEN
      RETURN NEW;
    END IF;

    SELECT cp.value_norm
      INTO v_email_norm
      FROM ludy_kernel.contact_point cp
     WHERE cp.org_id = NEW.org_id
       AND cp.id = NEW.contact_point_id
       AND cp.kind = 'email'
       AND cp.erased_at IS NULL
       AND cp.value_norm IS NOT NULL;

    IF v_email_norm IS NULL THEN
      RETURN NEW;
    END IF;

    IF EXISTS (
      SELECT 1
        FROM ludy_kernel.mail_suppression ms
       WHERE ms.org_id = NEW.org_id
         AND ms.to_hash = ludy_kernel.mail_address_hash(v_email_norm)
         AND ms.scope <> 'followup'
         AND ms.lifted_at IS NULL
    ) THEN
      RETURN NEW;
    END IF;

    INSERT INTO ludy_email.sequence_enrollment (
      org_id,
      sequence_id,
      contact_point_id,
      status,
      current_step,
      next_send_at,
      enrolled_at,
      completed_at,
      stopped_at,
      updated_at
    )
    SELECT
      NEW.org_id,
      s.id,
      NEW.contact_point_id,
      'active',
      0,
      v_now + pg_catalog.make_interval(hours => st.delay_hours),
      v_now,
      NULL,
      NULL,
      v_now
    FROM ludy_email.sequence s
    JOIN LATERAL (
      SELECT ss.delay_hours
        FROM ludy_email.sequence_step ss
       WHERE ss.org_id = s.org_id
         AND ss.sequence_id = s.id
       ORDER BY ss.step_order ASC
       LIMIT 1
    ) st ON true
    WHERE s.org_id = NEW.org_id
      AND s.topic_id = NEW.topic_id
      AND s.trigger_kind = 'topic_subscribed'
      AND s.status = 'active'
      AND s.approved_content_hash IS NOT NULL
    ON CONFLICT (org_id, sequence_id, contact_point_id) WHERE status = 'active' DO NOTHING;
  ELSIF v_cur_status = 'unsubscribed'
        AND NEW.status = 'unsubscribed'
        AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'unsubscribed') THEN
    UPDATE ludy_email.sequence_enrollment e
       SET status = 'stopped_unsubscribed',
           next_send_at = NULL,
           stopped_at = v_now,
           updated_at = v_now
      FROM ludy_email.sequence s
     WHERE e.org_id = NEW.org_id
       AND s.org_id = e.org_id
       AND s.id = e.sequence_id
       AND e.contact_point_id = NEW.contact_point_id
       AND s.topic_id = NEW.topic_id
       AND s.stop_on_unsubscribe = true
       AND e.status IN ('active', 'paused');
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_email.sequence_subscription_sync()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
CREATE OR REPLACE FUNCTION ludy_email.api_v1_sequence_enroll(
  p_key_sha256 text,
  p_idempotency_key text,
  p_request_hash text,
  p_sequence_id uuid,
  p_contact_point_id uuid,
  p_email text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_idem_key text := NULLIF(pg_catalog.btrim(COALESCE(p_idempotency_key, '')), '');
  v_idem_actor text;
  v_existing record;
  v_seq record;
  v_first_delay_hours integer;
  v_cp_id uuid;
  v_party_id uuid;
  v_email text;
  v_hash text;
  v_sup_reason text := NULL;
  v_sub_status text := NULL;
  v_enr record;
  v_already_enrolled boolean := false;
  v_found_enr boolean := false;
  v_attempt integer := 0;
  v_next_send_at timestamptz;
  v_audit_hash text;
  v_response jsonb;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.key_prefix,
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

  IF NOT ('email:contacts' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  IF p_sequence_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SEQUENCE_NOT_FOUND', 'httpStatus', 404, 'message', 'Sequence not found');
  END IF;

  IF p_contact_point_id IS NULL AND NULLIF(pg_catalog.btrim(COALESCE(p_email, '')), '') IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Either contactPointId or email is required');
  END IF;

  IF v_idem_key IS NOT NULL THEN
    IF pg_catalog.length(v_idem_key) > 128 THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'IDEMPOTENCY_KEY_INVALID', 'httpStatus', 400, 'message', 'Idempotency-Key header must be 1 to 128 characters');
    END IF;
    IF p_request_hash IS NULL OR p_request_hash !~ '^[0-9a-f]{64}$' THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid request digest');
    END IF;

    v_idem_actor := 'api_key:' || v_ak.key_id::text || ':sequences.enroll';
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('email.api_v1.idem:' || v_ak.org_id::text || ':' || v_idem_actor || ':' || v_idem_key, 0)
    );

    SELECT ik.request_sha256, ik.response
    INTO v_existing
    FROM ludy_kernel.idempotency_key ik
    WHERE ik.org_id = v_ak.org_id
      AND ik.actor_key = v_idem_actor
      AND ik.key = v_idem_key;

    IF FOUND THEN
      IF v_existing.request_sha256 IS DISTINCT FROM p_request_hash THEN
        RETURN pg_catalog.jsonb_build_object('status', 'idempotency_conflict');
      END IF;
      RETURN pg_catalog.jsonb_build_object('status', 'ok', 'replayed', true, 'response', v_existing.response);
    END IF;
  END IF;

  SELECT s.id, s.topic_id, s.status, s.approved_content_hash, s.approved_by, s.approved_at
  INTO v_seq
  FROM ludy_email.sequence s
  WHERE s.org_id = v_ak.org_id
    AND s.id = p_sequence_id
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SEQUENCE_NOT_FOUND', 'httpStatus', 404, 'message', 'Sequence not found');
  END IF;

  IF v_seq.approved_content_hash IS NULL OR v_seq.approved_by IS NULL OR v_seq.approved_at IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SEQUENCE_NOT_APPROVED', 'httpStatus', 409, 'message', 'Sequence must be human-approved before contacts can be enrolled');
  END IF;

  IF v_seq.status <> 'active' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SEQUENCE_NOT_ACTIVE', 'httpStatus', 409, 'message', 'Sequence must be active before contacts can be enrolled');
  END IF;

  SELECT ss.delay_hours
  INTO v_first_delay_hours
  FROM ludy_email.sequence_step ss
  WHERE ss.org_id = v_ak.org_id
    AND ss.sequence_id = v_seq.id
  ORDER BY ss.step_order ASC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SEQUENCE_HAS_NO_STEPS', 'httpStatus', 422, 'message', 'Sequence has no steps configured');
  END IF;

  IF p_contact_point_id IS NOT NULL THEN
    SELECT cp.id, cp.party_id, cp.value_norm
    INTO v_cp_id, v_party_id, v_email
    FROM ludy_kernel.contact_point cp
    JOIN ludy_kernel.party p ON p.org_id = cp.org_id AND p.id = cp.party_id
    WHERE cp.org_id = v_ak.org_id
      AND cp.id = p_contact_point_id
      AND cp.kind = 'email'
      AND cp.erased_at IS NULL
      AND p.duplicate_of IS NULL
      AND p.erased_at IS NULL;
  ELSE
    v_email := pg_catalog.lower(pg_catalog.btrim(p_email));
    IF pg_catalog.length(v_email) NOT BETWEEN 3 AND 254 OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'INVALID_EMAIL', 'httpStatus', 422, 'message', 'Invalid email address');
    END IF;
    SELECT cp.id, cp.party_id, cp.value_norm
    INTO v_cp_id, v_party_id, v_email
    FROM ludy_kernel.contact_point cp
    JOIN ludy_kernel.party p ON p.org_id = cp.org_id AND p.id = cp.party_id
    WHERE cp.org_id = v_ak.org_id
      AND cp.kind = 'email'
      AND cp.value_norm = v_email
      AND cp.erased_at IS NULL
      AND p.duplicate_of IS NULL
      AND p.erased_at IS NULL
    ORDER BY cp.created_at ASC, cp.id ASC
    LIMIT 1;
  END IF;

  IF v_cp_id IS NULL OR v_party_id IS NULL OR v_email IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CONTACT_NOT_FOUND', 'httpStatus', 404, 'message', 'Email contact not found');
  END IF;

  PERFORM 1
  FROM ludy_kernel.party p
  WHERE p.org_id = v_ak.org_id
    AND p.id = v_party_id
    AND p.duplicate_of IS NULL
    AND p.erased_at IS NULL
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CONTACT_NOT_FOUND', 'httpStatus', 404, 'message', 'Email contact not found');
  END IF;

  SELECT cp.value_norm
  INTO v_email
  FROM ludy_kernel.contact_point cp
  WHERE cp.org_id = v_ak.org_id
    AND cp.id = v_cp_id
    AND cp.kind = 'email'
    AND cp.erased_at IS NULL
  FOR SHARE;

  IF NOT FOUND OR v_email IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CONTACT_NOT_FOUND', 'httpStatus', 404, 'message', 'Email contact not found');
  END IF;

  v_hash := ludy_kernel.mail_address_hash(v_email);
  IF v_hash IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'INVALID_EMAIL', 'httpStatus', 422, 'message', 'Invalid email address');
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'ludy_kernel.mail_suppression:' || v_ak.org_id::text || ':b' || ((('x' || pg_catalog.left(v_hash, 2))::bit(8)::int) & 31)::text,
      0
    )
  );

  SELECT ms.reason
  INTO v_sup_reason
  FROM ludy_kernel.mail_suppression ms
  WHERE ms.org_id = v_ak.org_id
    AND ms.to_hash = v_hash
    AND ms.scope <> 'followup'
    AND ms.lifted_at IS NULL
  ORDER BY
    CASE
      WHEN ms.reason = 'erasure' THEN 1
      WHEN ms.reason = 'complaint' THEN 2
      WHEN ms.scope = 'all' THEN 3
      ELSE 4
    END ASC
  LIMIT 1;

  IF v_sup_reason = 'erasure' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CONTACT_ERASED_SUPPRESSED', 'httpStatus', 409, 'message', 'This email address was erased under PDPL and cannot be enrolled');
  ELSIF v_sup_reason = 'complaint' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'MAIL_COMPLAINT_REQUIRES_DOI', 'httpStatus', 409, 'message', 'This email address reported spam and cannot be enrolled');
  ELSIF v_sup_reason IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CONTACT_SUPPRESSED', 'httpStatus', 409, 'message', 'This email address is suppressed (' || v_sup_reason || ')');
  END IF;

  SELECT s.status
  INTO v_sub_status
  FROM ludy_email.subscription s
  WHERE s.org_id = v_ak.org_id
    AND s.contact_point_id = v_cp_id
    AND s.topic_id = v_seq.topic_id
  FOR SHARE;

  IF v_sub_status IS DISTINCT FROM 'subscribed' THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'CONTACT_NOT_SUBSCRIBED',
      'httpStatus', 409,
      'message', 'Contact must have an active subscribed status for the sequence topic before enrollment'
    );
  END IF;

  v_next_send_at := v_now + pg_catalog.make_interval(hours => v_first_delay_hours);

  FOR v_attempt IN 1..2 LOOP
    INSERT INTO ludy_email.sequence_enrollment (
      org_id, sequence_id, contact_point_id, status, current_step, next_send_at, enrolled_at, completed_at, stopped_at, updated_at
    )
    VALUES (
      v_ak.org_id, v_seq.id, v_cp_id, 'active', 0, v_next_send_at, v_now, NULL, NULL, v_now
    )
    ON CONFLICT (org_id, sequence_id, contact_point_id) WHERE status = 'active' DO NOTHING
    RETURNING id, status, current_step, next_send_at, enrolled_at INTO v_enr;

    IF FOUND THEN
      v_already_enrolled := false;
      v_found_enr := true;
      EXIT;
    END IF;

    SELECT e.id, e.status, e.current_step, e.next_send_at, e.enrolled_at
    INTO v_enr
    FROM ludy_email.sequence_enrollment e
    WHERE e.org_id = v_ak.org_id
      AND e.sequence_id = v_seq.id
      AND e.contact_point_id = v_cp_id
      AND e.status = 'active'
    LIMIT 1
    FOR SHARE;

    IF FOUND THEN
      v_already_enrolled := true;
      v_found_enr := true;
      EXIT;
    END IF;
  END LOOP;

  IF NOT v_found_enr THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SEQUENCE_ENROLLMENT_CONFLICT',
      'httpStatus', 409,
      'message', 'Concurrent sequence enrollment update; please retry'
    );
  END IF;

  v_audit_hash := COALESCE(
    CASE WHEN p_request_hash IS NOT NULL AND p_request_hash ~ '^[0-9a-f]{64}$' THEN p_request_hash ELSE NULL END,
    pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_ak.key_id::text || ':' || v_seq.id::text || ':' || v_cp_id::text, 'UTF8')), 'hex')
  );

  INSERT INTO ludy_kernel.audit_event (
    org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail
  )
  VALUES (
    v_ak.org_id,
    v_now,
    'system',
    NULL,
    'email.api_v1.sequences.enroll',
    ludy_kernel.uuid_v7(),
    'ok',
    NULL,
    v_enr.id,
    v_audit_hash,
    pg_catalog.jsonb_build_object(
      'apiKeyId', v_ak.key_id,
      'keyPrefix', v_ak.key_prefix,
      'sequenceId', v_seq.id,
      'contactPointId', v_cp_id,
      'enrollmentId', v_enr.id,
      'alreadyEnrolled', v_already_enrolled
    )
  );

  v_response := pg_catalog.jsonb_build_object(
    'enrollmentId', v_enr.id,
    'sequenceId', v_seq.id,
    'contactPointId', v_cp_id,
    'status', v_enr.status,
    'currentStep', v_enr.current_step,
    'nextSendAt', CASE WHEN v_enr.next_send_at IS NOT NULL THEN pg_catalog.to_char(v_enr.next_send_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE NULL END,
    'enrolledAt', pg_catalog.to_char(v_enr.enrolled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'alreadyEnrolled', v_already_enrolled
  );

  IF v_idem_key IS NOT NULL THEN
    INSERT INTO ludy_kernel.idempotency_key (org_id, actor_key, key, command, request_sha256, response, created_at)
    VALUES (v_ak.org_id, v_idem_actor, v_idem_key, 'email.api_v1.sequences.enroll', p_request_hash, v_response, v_now)
    ON CONFLICT (org_id, actor_key, key) DO NOTHING;
  END IF;

  RETURN pg_catalog.jsonb_build_object('status', 'ok', 'replayed', false, 'response', v_response);
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_v1_sequence_enroll(text, text, text, uuid, uuid, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_v1_sequence_enroll(text, text, text, uuid, uuid, text) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_v1_sequence_enroll(text, text, text, uuid, uuid, text) TO ludy_app;
CREATE OR REPLACE FUNCTION ludy_email.api_v1_subscription_record(
  p_key_sha256 text,
  p_idempotency_key text,
  p_request_hash text,
  p_contact_point_id uuid,
  p_email text,
  p_topic_id uuid,
  p_action text,
  p_basis text,
  p_evidence jsonb,
  p_consent_text_version text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_idem_key text := NULLIF(pg_catalog.btrim(COALESCE(p_idempotency_key, '')), '');
  v_idem_actor text;
  v_existing record;
  v_action text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_action, '')));
  v_basis text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_basis, '')));
  v_topic record;
  v_cp_id uuid;
  v_party_id uuid;
  v_email text;
  v_hash text;
  v_sup_reason text := NULL;
  v_version text;
  v_evidence jsonb;
  v_attested_origin text;
  v_consented_at text;
  v_meta_hash text;
  v_event_id uuid;
  v_sub_id uuid;
  v_sub_status text;
  v_prev_sub_status text := NULL;
  v_cur_sub record;
  v_doi_recent integer := 0;
  v_token_recent integer := 0;
  v_today date := (pg_catalog.now() AT TIME ZONE 'UTC')::date;
  v_daily_cap integer := 1000;
  v_sent_today integer := 0;
  v_msg_id uuid := NULL;
  v_msg_hdr text;
  v_clean_org text;
  v_clean_topic text;
  v_clean_pref text;
  v_audit_hash text;
  v_response jsonb;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.key_prefix,
    ak.scopes,
    t.name AS org_name,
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

  IF NOT ('email:contacts' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  IF v_action NOT IN ('opt_in', 'opt_out') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'action must be opt_in or opt_out');
  END IF;

  IF v_action = 'opt_in' AND v_basis NOT IN ('api', 'double_opt_in') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'opt_in basis must be api or double_opt_in');
  END IF;

  IF v_action = 'opt_out' THEN
    v_basis := 'api';
  END IF;

  IF p_contact_point_id IS NULL AND NULLIF(pg_catalog.btrim(COALESCE(p_email, '')), '') IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Either contactPointId or email is required');
  END IF;

  IF v_idem_key IS NOT NULL THEN
    IF pg_catalog.length(v_idem_key) > 128 THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'IDEMPOTENCY_KEY_INVALID', 'httpStatus', 400, 'message', 'Idempotency-Key header must be 1 to 128 characters');
    END IF;
    IF p_request_hash IS NULL OR p_request_hash !~ '^[0-9a-f]{64}$' THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid request digest');
    END IF;

    v_idem_actor := 'api_key:' || v_ak.key_id::text || ':subscriptions';
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('email.api_v1.idem:' || v_ak.org_id::text || ':' || v_idem_actor || ':' || v_idem_key, 0)
    );

    SELECT ik.request_sha256, ik.response
    INTO v_existing
    FROM ludy_kernel.idempotency_key ik
    WHERE ik.org_id = v_ak.org_id
      AND ik.actor_key = v_idem_actor
      AND ik.key = v_idem_key;

    IF FOUND THEN
      IF v_existing.request_sha256 IS DISTINCT FROM p_request_hash THEN
        RETURN pg_catalog.jsonb_build_object('status', 'idempotency_conflict');
      END IF;
      RETURN pg_catalog.jsonb_build_object('status', 'ok', 'replayed', true, 'response', v_existing.response);
    END IF;
  END IF;

  -- Match shared topic -> party -> contact_point -> mail_suppression bucket lock order.
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(
    pg_catalog.hashtextextended('ludy_email.topic:' || v_ak.org_id::text, 0)
  );

  IF p_topic_id IS NOT NULL THEN
    SELECT tp.id, tp.name, tp.preference_text, tp.archived_at
    INTO v_topic
    FROM ludy_email.topic tp
    WHERE tp.org_id = v_ak.org_id
      AND tp.id = p_topic_id
    FOR SHARE;
  ELSE
    SELECT tp.id, tp.name, tp.preference_text, tp.archived_at
    INTO v_topic
    FROM ludy_email.topic tp
    WHERE tp.org_id = v_ak.org_id
      AND tp.is_default = true
      AND tp.archived_at IS NULL
    ORDER BY tp.created_at ASC, tp.id ASC
    LIMIT 1
    FOR SHARE;
  END IF;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'TOPIC_NOT_FOUND', 'httpStatus', 404, 'message', 'Email topic not found');
  END IF;

  IF v_action = 'opt_in' AND v_topic.archived_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'TOPIC_ARCHIVED', 'httpStatus', 409, 'message', 'Email topic is archived');
  END IF;

  IF p_contact_point_id IS NOT NULL THEN
    SELECT cp.id, cp.party_id, cp.value_norm
    INTO v_cp_id, v_party_id, v_email
    FROM ludy_kernel.contact_point cp
    JOIN ludy_kernel.party p ON p.org_id = cp.org_id AND p.id = cp.party_id
    WHERE cp.org_id = v_ak.org_id
      AND cp.id = p_contact_point_id
      AND cp.kind = 'email'
      AND cp.erased_at IS NULL
      AND p.duplicate_of IS NULL
      AND p.erased_at IS NULL;
  ELSE
    v_email := pg_catalog.lower(pg_catalog.btrim(p_email));
    IF pg_catalog.length(v_email) NOT BETWEEN 3 AND 254 OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'INVALID_EMAIL', 'httpStatus', 422, 'message', 'Invalid email address');
    END IF;
    SELECT cp.id, cp.party_id, cp.value_norm
    INTO v_cp_id, v_party_id, v_email
    FROM ludy_kernel.contact_point cp
    JOIN ludy_kernel.party p ON p.org_id = cp.org_id AND p.id = cp.party_id
    WHERE cp.org_id = v_ak.org_id
      AND cp.kind = 'email'
      AND cp.value_norm = v_email
      AND cp.erased_at IS NULL
      AND p.duplicate_of IS NULL
      AND p.erased_at IS NULL
    ORDER BY cp.created_at ASC, cp.id ASC
    LIMIT 1;
  END IF;

  IF v_cp_id IS NULL OR v_party_id IS NULL OR v_email IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CONTACT_NOT_FOUND', 'httpStatus', 404, 'message', 'Email contact not found');
  END IF;

  PERFORM 1
  FROM ludy_kernel.party p
  WHERE p.org_id = v_ak.org_id
    AND p.id = v_party_id
    AND p.duplicate_of IS NULL
    AND p.erased_at IS NULL
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CONTACT_NOT_FOUND', 'httpStatus', 404, 'message', 'Email contact not found');
  END IF;

  SELECT cp.value_norm
  INTO v_email
  FROM ludy_kernel.contact_point cp
  WHERE cp.org_id = v_ak.org_id
    AND cp.id = v_cp_id
    AND cp.kind = 'email'
    AND cp.erased_at IS NULL
  FOR UPDATE;

  IF NOT FOUND OR v_email IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CONTACT_NOT_FOUND', 'httpStatus', 404, 'message', 'Email contact not found');
  END IF;

  v_hash := ludy_kernel.mail_address_hash(v_email);
  IF v_hash IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'INVALID_EMAIL', 'httpStatus', 422, 'message', 'Invalid email address');
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'ludy_kernel.mail_suppression:' || v_ak.org_id::text || ':b' || ((('x' || pg_catalog.left(v_hash, 2))::bit(8)::int) & 31)::text,
      0
    )
  );

  v_version := ludy_email.normalize_consent_text_version(
    v_ak.org_id,
    COALESCE(NULLIF(pg_catalog.btrim(COALESCE(p_consent_text_version, '')), ''), 'v1')
  );
  v_meta_hash := NULLIF(pg_catalog.btrim(COALESCE(p_evidence ->> 'metaHash', '')), '');
  IF v_meta_hash IS NOT NULL AND v_meta_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid evidence metaHash');
  END IF;

  IF v_action = 'opt_in' THEN
    -- Strict assertNotSuppressedForOptIn priority: erasure -> complaint -> scope='all' -> any other active suppression.
    SELECT ms.reason
    INTO v_sup_reason
    FROM ludy_kernel.mail_suppression ms
    WHERE ms.org_id = v_ak.org_id
      AND ms.to_hash = v_hash
      AND ms.scope <> 'followup'
      AND ms.lifted_at IS NULL
    ORDER BY
      CASE
        WHEN ms.reason = 'erasure' THEN 1
        WHEN ms.reason = 'complaint' THEN 2
        WHEN ms.scope = 'all' THEN 3
        ELSE 4
      END ASC
    LIMIT 1;

    IF v_sup_reason = 'erasure' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'CONTACT_ERASED_SUPPRESSED',
        'httpStatus', 409,
        'message', 'This email address was erased under PDPL and cannot be opted in'
      );
    ELSIF v_sup_reason = 'complaint' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'MAIL_COMPLAINT_REQUIRES_DOI',
        'httpStatus', 409,
        'message', 'This email address reported spam and cannot be opted in via API'
      );
    ELSIF v_sup_reason IS NOT NULL THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'CONTACT_SUPPRESSED',
        'httpStatus', 409,
        'message', 'This email address is currently suppressed (' || v_sup_reason || ')'
      );
    END IF;

    IF v_basis = 'api' THEN
      v_attested_origin := NULLIF(pg_catalog.btrim(COALESCE(p_evidence ->> 'attestedOrigin', '')), '');
      v_consented_at := NULLIF(pg_catalog.btrim(COALESCE(p_evidence ->> 'consentedAt', '')), '');
      IF p_evidence IS NULL
         OR pg_catalog.jsonb_typeof(p_evidence) <> 'object'
         OR (p_evidence -> 'legalConfirmed') IS DISTINCT FROM 'true'::jsonb
         OR v_attested_origin IS NULL
         OR v_attested_origin NOT IN ('front_desk', 'trade_show', 'paper_form', 'phone_call', 'checkout', 'web_form', 'api', 'crm_sync', 'other') THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'CONSENT_ATTESTATION_REQUIRED',
          'httpStatus', 422,
          'message', 'basis=api opt_in requires structured attestation evidence (attestedOrigin and legalConfirmed=true)'
        );
      END IF;
      IF v_consented_at IS NOT NULL AND v_consented_at !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$' THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid consentedAt ISO-8601 timestamp');
      END IF;

      v_evidence := pg_catalog.jsonb_build_object(
        'channel', 'api',
        'attestedOrigin', v_attested_origin,
        'attestedBasis', 'api',
        'consentTextVersion', v_version,
        'legalConfirmed', true
      );
      IF v_consented_at IS NOT NULL THEN
        v_evidence := v_evidence || pg_catalog.jsonb_build_object('consentedAt', v_consented_at);
      END IF;
      IF v_meta_hash IS NOT NULL THEN
        v_evidence := v_evidence || pg_catalog.jsonb_build_object('metaHash', v_meta_hash);
      END IF;
      v_sub_status := 'subscribed';
    ELSE
      SELECT s.id, s.status, s.latest_event_id
      INTO v_cur_sub
      FROM ludy_email.subscription s
      WHERE s.org_id = v_ak.org_id
        AND s.contact_point_id = v_cp_id
        AND s.topic_id = v_topic.id
      FOR UPDATE;

      IF FOUND AND v_cur_sub.status = 'subscribed' THEN
        v_sub_id := v_cur_sub.id;
        v_event_id := v_cur_sub.latest_event_id;
        v_sub_status := 'subscribed';
      ELSE
        -- basis = 'double_opt_in': rate-limit DOI confirmation emails to 5/hour per (org, contact_point, topic).
        SELECT pg_catalog.count(*)::integer
        INTO v_doi_recent
        FROM ludy_email.consent_event ce
        WHERE ce.org_id = v_ak.org_id
          AND ce.contact_point_id = v_cp_id
          AND ce.topic_id = v_topic.id
          AND ce.action = 'opt_in'
          AND ce.basis = 'double_opt_in'
          AND ce.created_at > v_now - interval '1 hour';

        SELECT pg_catalog.count(*)::integer
        INTO v_token_recent
        FROM ludy_email.opt_in_token ot
        WHERE ot.org_id = v_ak.org_id
          AND ot.contact_point_id = v_cp_id
          AND ot.topic_id = v_topic.id
          AND ot.created_at > v_now - interval '1 hour';

        IF GREATEST(v_doi_recent, v_token_recent) >= 5 THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'RATE_LIMITED', 'httpStatus', 429, 'message', 'Too many double opt-in confirmation requests for this contact and topic');
        END IF;

        -- Count double opt-in confirmation mails against the org's atomic UTC-day API send cap.
        SELECT COALESCE(ms.api_daily_send_cap, 1000)
        INTO v_daily_cap
        FROM ludy_email.marketing_setting ms
        WHERE ms.org_id = v_ak.org_id;
        v_daily_cap := COALESCE(v_daily_cap, 1000);

        INSERT INTO ludy_email.api_daily_usage (org_id, day, sent_count, updated_at)
        VALUES (v_ak.org_id, v_today, 0, v_now)
        ON CONFLICT (org_id, day) DO NOTHING;

        UPDATE ludy_email.api_daily_usage u
        SET sent_count = u.sent_count + 1,
            updated_at = v_now
        WHERE u.org_id = v_ak.org_id
          AND u.day = v_today
          AND u.sent_count < v_daily_cap
        RETURNING u.sent_count INTO v_sent_today;

        IF NOT FOUND THEN
          RETURN pg_catalog.jsonb_build_object(
            'status', 'error',
            'code', 'DAILY_CAP_EXCEEDED',
            'httpStatus', 429,
            'message', 'Organization daily email API send cap (' || v_daily_cap::text || ') reached'
          );
        END IF;

        v_evidence := pg_catalog.jsonb_build_object(
          'channel', 'api',
          'consentTextVersion', v_version
        );
        IF v_meta_hash IS NOT NULL THEN
          v_evidence := v_evidence || pg_catalog.jsonb_build_object('metaHash', v_meta_hash);
        END IF;
        v_sub_status := 'pending';
      END IF;
    END IF;

    IF v_sub_id IS NULL THEN
      INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
      VALUES (v_ak.org_id, v_cp_id, v_topic.id, 'opt_in', v_basis, 'api', v_evidence, v_now)
      RETURNING id INTO v_event_id;

      INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
      VALUES (v_ak.org_id, v_cp_id, v_topic.id, v_sub_status, v_event_id, v_now, v_now)
      ON CONFLICT (org_id, contact_point_id, topic_id) DO UPDATE
        SET status = EXCLUDED.status,
            latest_event_id = EXCLUDED.latest_event_id,
            updated_at = EXCLUDED.updated_at
      RETURNING id INTO v_sub_id;

      IF v_basis = 'double_opt_in' THEN
        v_clean_org := pg_catalog.left(COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_ak.org_name, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 'Ludy'), 200);
        v_clean_topic := pg_catalog.left(COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_topic.name, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 'Email'), 120);
        v_clean_pref := pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_topic.preference_text, ''), '[[:cntrl:]]+', ' ', 'g')), 500);
        v_msg_id := ludy_kernel.uuid_v7();
        v_msg_hdr := '<' || v_msg_id::text || '@ludy.local>';
        INSERT INTO ludy_kernel.mail_message (
          org_id, id, stream, source, source_id, template_key, template_version,
          to_address, to_hash, subject, payload, message_id_header, status, created_by, created_at, updated_at
        )
        VALUES (
          v_ak.org_id,
          v_msg_id,
          'transactional',
          'email.api_v1.doi',
          v_event_id,
          'email.signup_confirm',
          1,
          v_email,
          v_hash,
          '[' || v_clean_org || '] Xác nhận đăng ký nhận email: ' || v_clean_topic,
          pg_catalog.jsonb_build_object(
            'contactPointId', v_cp_id,
            'topicId', v_topic.id,
            'orgName', v_clean_org,
            'topicName', v_clean_topic,
            'preferenceText', v_clean_pref,
            'source', 'api',
            'consentTextVersion', v_version
          ),
          v_msg_hdr,
          'queued',
          NULL,
          v_now,
          v_now
        );
      END IF;
    END IF;
  ELSE
    -- opt_out
    v_evidence := pg_catalog.jsonb_build_object(
      'channel', 'api',
      'consentTextVersion', v_version
    );
    IF v_meta_hash IS NOT NULL THEN
      v_evidence := v_evidence || pg_catalog.jsonb_build_object('metaHash', v_meta_hash);
    END IF;
    v_sub_status := 'unsubscribed';

    SELECT s.status
    INTO v_prev_sub_status
    FROM ludy_email.subscription s
    WHERE s.org_id = v_ak.org_id
      AND s.contact_point_id = v_cp_id
      AND s.topic_id = v_topic.id
    FOR UPDATE;

    INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
    VALUES (v_ak.org_id, v_cp_id, v_topic.id, 'opt_out', 'api', 'api', v_evidence, v_now)
    RETURNING id INTO v_event_id;

    INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
    VALUES (v_ak.org_id, v_cp_id, v_topic.id, 'unsubscribed', v_event_id, v_now, v_now)
    ON CONFLICT (org_id, contact_point_id, topic_id) DO UPDATE
      SET status = EXCLUDED.status,
          latest_event_id = EXCLUDED.latest_event_id,
          updated_at = EXCLUDED.updated_at
    RETURNING id INTO v_sub_id;

    IF v_prev_sub_status IS DISTINCT FROM 'unsubscribed' THEN
      PERFORM ludy_email.webhook_enqueue_internal(v_ak.org_id, 'email.unsubscribed', NULL, NULL, v_now, v_cp_id, v_topic.id);
    END IF;

    UPDATE ludy_email.opt_in_token
    SET consumed_at = v_now
    WHERE org_id = v_ak.org_id
      AND contact_point_id = v_cp_id
      AND topic_id = v_topic.id
      AND consumed_at IS NULL;
  END IF;

  v_audit_hash := COALESCE(
    CASE WHEN p_request_hash IS NOT NULL AND p_request_hash ~ '^[0-9a-f]{64}$' THEN p_request_hash ELSE NULL END,
    pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_ak.key_id::text || ':' || v_event_id::text, 'UTF8')), 'hex')
  );

  INSERT INTO ludy_kernel.audit_event (
    org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail
  )
  VALUES (
    v_ak.org_id,
    v_now,
    'system',
    NULL,
    'email.api_v1.subscriptions.record',
    ludy_kernel.uuid_v7(),
    'ok',
    NULL,
    v_sub_id,
    v_audit_hash,
    pg_catalog.jsonb_build_object(
      'apiKeyId', v_ak.key_id,
      'keyPrefix', v_ak.key_prefix,
      'contactPointId', v_cp_id,
      'topicId', v_topic.id,
      'action', v_action,
      'basis', v_basis,
      'status', v_sub_status,
      'eventId', v_event_id,
      'confirmationQueued', v_msg_id IS NOT NULL
    )
  );

  v_response := pg_catalog.jsonb_build_object(
    'subscriptionId', v_sub_id,
    'contactPointId', v_cp_id,
    'topicId', v_topic.id,
    'action', v_action,
    'basis', v_basis,
    'status', v_sub_status,
    'eventId', v_event_id,
    'confirmationQueued', v_msg_id IS NOT NULL,
    'confirmationMessageId', v_msg_id
  );

  IF v_idem_key IS NOT NULL THEN
    INSERT INTO ludy_kernel.idempotency_key (org_id, actor_key, key, command, request_sha256, response, created_at)
    VALUES (v_ak.org_id, v_idem_actor, v_idem_key, 'email.api_v1.subscriptions.record', p_request_hash, v_response, v_now)
    ON CONFLICT (org_id, actor_key, key) DO NOTHING;
  END IF;

  RETURN pg_catalog.jsonb_build_object('status', 'ok', 'replayed', false, 'response', v_response);
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_v1_subscription_record(text, text, text, uuid, text, uuid, text, text, jsonb, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_v1_subscription_record(text, text, text, uuid, text, uuid, text, text, jsonb, text) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_v1_subscription_record(text, text, text, uuid, text, uuid, text, text, jsonb, text) TO ludy_app;
