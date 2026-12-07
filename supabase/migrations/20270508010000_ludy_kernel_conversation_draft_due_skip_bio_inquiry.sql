-- SPDX-License-Identifier: AGPL-3.0-only
-- Bio page inquiry form (#6828):
-- Restate ludy_kernel.conversation_draft_due(integer) verbatim from 20270507200000_ludy_kernel_conversation_away_auto_reply.sql
-- (preserving #6830's NOT m.is_auto_reply clause) and adding ch.provider <> 'bio_inquiry',
-- because bio_inquiry has no external platform reply path and openDraft refuses it with REPLY_NOT_SUPPORTED;
-- leaving it in the global LIMIT 5 scan would starve automatic drafting across all tenants for 48 hours.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_draft_due(p_limit integer)
RETURNS TABLE (org_id uuid, conversation_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CONVERSATION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT c.org_id, c.id
  FROM ludy_kernel.conversation c
  JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active'
  JOIN ludy_kernel.channel_connection ch
    ON ch.org_id = c.org_id
   AND ch.id = c.channel_connection_id
   AND ch.status = 'active'
   AND ch.provider <> 'bio_inquiry'
  LEFT JOIN ludy_kernel.conversation_setting s ON s.org_id = c.org_id
  WHERE c.status = 'new' AND c.last_seq >= 1 AND COALESCE(s.auto_draft, true)
    AND c.last_inbound_at > pg_catalog.now() - pg_catalog.make_interval(hours => 48)
    AND c.last_inbound_at < pg_catalog.now() - pg_catalog.make_interval(secs => 20)
    AND (c.reply_window_until IS NULL OR c.reply_window_until > pg_catalog.now())
    AND (SELECT pg_catalog.count(*) FROM ludy_kernel.conversation_draft a
         WHERE a.org_id = c.org_id AND a.conversation_id = c.id AND a.source = 'auto' AND a.created_at > pg_catalog.now() - pg_catalog.make_interval(hours => 1)) < 3
    AND COALESCE((
      SELECT m.direction = 'in' AND m.platform_removed_at IS NULL
      FROM ludy_kernel.conversation_message m
      WHERE m.org_id = c.org_id AND m.conversation_id = c.id AND NOT m.is_auto_reply
      ORDER BY m.seq DESC
      LIMIT 1
    ), false)
    AND NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation_draft d
                    WHERE d.org_id = c.org_id AND d.conversation_id = c.id AND (d.state IN ('requested', 'live') OR d.basis_seq >= c.last_seq))
  ORDER BY c.last_inbound_at, c.id
  LIMIT LEAST(GREATEST(p_limit, 1), 100);
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.conversation_draft_due(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_draft_due(integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_draft_due(integer) TO ludy_worker;
