-- SPDX-License-Identifier: AGPL-3.0-only
-- Front-style internal note @mentions (#12218, Phase B2):
--   1. Adds bounded `mentioned_user_ids uuid[] NOT NULL DEFAULT '{}'` to `ludy_kernel.conversation_note`
--      while preserving note immutability (REVOKE UPDATE stays in force).
--   2. Adds `ludy_kernel.conversation_filter_readable_mentions(uuid, uuid[])` so both user commands
--      (kernel.conversation.note) and system dispatch (kernel.notification.dispatch) filter mentions
--      strictly to active same-org members who satisfy `ludy_kernel.conversation_access` read rules.

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.conversation_note
  ADD COLUMN IF NOT EXISTS mentioned_user_ids uuid[] NOT NULL DEFAULT '{}';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_kernel.conversation_note'::regclass
      AND conname = 'conversation_note_mentioned_user_ids_ck'
  ) THEN
    ALTER TABLE ludy_kernel.conversation_note
      ADD CONSTRAINT conversation_note_mentioned_user_ids_ck
      CHECK (
        pg_catalog.cardinality(mentioned_user_ids) <= 20
        AND pg_catalog.array_position(mentioned_user_ids, NULL) IS NULL
      ) NOT VALID;
  END IF;
  ALTER TABLE ludy_kernel.conversation_note
    VALIDATE CONSTRAINT conversation_note_mentioned_user_ids_ck;
END $$;

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_filter_readable_mentions(
  p_conversation_id uuid,
  p_user_ids uuid[]
)
RETURNS uuid[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org_id uuid := ludy_kernel.ctx_org_id();
  v_kind text;
  v_connection_id uuid;
  v_result uuid[];
BEGIN
  IF v_org_id IS NULL OR p_conversation_id IS NULL OR p_user_ids IS NULL OR pg_catalog.cardinality(p_user_ids) = 0 THEN
    RETURN '{}'::uuid[];
  END IF;

  SELECT c.kind, c.channel_connection_id
    INTO v_kind, v_connection_id
    FROM ludy_kernel.conversation c
   WHERE c.org_id = v_org_id
     AND c.id = p_conversation_id;

  IF NOT FOUND THEN
    RETURN '{}'::uuid[];
  END IF;

  IF ludy_kernel.ctx_actor_type() <> 'system'
     AND NOT ludy_kernel.conversation_access(v_kind, v_connection_id, false) THEN
    RETURN '{}'::uuid[];
  END IF;

  WITH requested AS (
    SELECT u.user_id, pg_catalog.min(u.ord) AS first_ord
      FROM pg_catalog.unnest(p_user_ids) WITH ORDINALITY AS u(user_id, ord)
     WHERE u.user_id IS NOT NULL
     GROUP BY u.user_id
  ),
  eligible AS (
    SELECT r.user_id, r.first_ord
      FROM requested r
      JOIN ludy_kernel.tenant_member m
        ON m.org_id = v_org_id
       AND m.user_id = r.user_id
     WHERE m.role IN ('owner', 'admin')
        OR (
          m.role IN ('member', 'viewer')
          AND (
            v_kind = 'comment_thread'
            OR (
              v_kind IN ('direct', 'email', 'lead')
              AND EXISTS (
                SELECT 1
                  FROM ludy_kernel.role_assignment ra
                  JOIN ludy_kernel.role_permission rp ON rp.role_key = ra.role_key
                 WHERE ra.org_id = m.org_id
                   AND ra.user_id = m.user_id
                   AND ra.legal_entity_id IS NULL
                   AND rp.permission = 'kernel.conversation.direct.read'
              )
            )
          )
          AND (
            NOT EXISTS (
              SELECT 1
                FROM ludy_kernel.channel_access x
               WHERE x.org_id = m.org_id
                 AND x.user_id = m.user_id
            )
            OR EXISTS (
              SELECT 1
                FROM ludy_kernel.channel_access x
               WHERE x.org_id = m.org_id
                 AND x.user_id = m.user_id
                 AND x.channel_connection_id = v_connection_id
            )
          )
        )
     ORDER BY r.first_ord
     LIMIT 20
  )
  SELECT COALESCE(pg_catalog.array_agg(e.user_id ORDER BY e.first_ord), '{}'::uuid[])
    INTO v_result
    FROM eligible e;

  RETURN COALESCE(v_result, '{}'::uuid[]);
END;
$$;

REVOKE ALL ON FUNCTION ludy_kernel.conversation_filter_readable_mentions(uuid, uuid[])
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_filter_readable_mentions(uuid, uuid[])
  TO ludy_tenant;
