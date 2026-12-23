-- SPDX-License-Identifier: AGPL-3.0-only
-- Customer avatar caching on ludy_kernel.conversation_identity (#11991):
--   1. Adds avatar_data_url (inline verified raster PNG/JPEG/WebP data URL, <= 131,072 bytes),
--      avatar_synced_at (last completed background avatar sync timestamp), and avatar_first_attempt_at
--      (first avatar sync attempt timestamp anchoring the bounded 24h CDN retry window) to
--      ludy_kernel.conversation_identity, grants ludy_tenant column-level UPDATE on all three columns,
--      and adds a partial index for unsynced identities ordered by request time.
--   2. Restates ludy_kernel.conversation_identity_erased_guard() (from 20270514020000) to enforce that erased
--      and tombstoned rows always have avatar_data_url IS NULL AND avatar_synced_at IS NULL AND
--      avatar_first_attempt_at IS NULL and forbid mutating any of those columns on erased/tombstone rows.
--   3. Restates ludy_kernel.conversation_sync_due() (from 20270414130000) so the worker selects active identities
--      needing either display_name or avatar sync, skips synthetic commenter:<thread> placeholders, matches
--      the connection's provider and account_scope, orders untouched rows ahead of retries, and caps each
--      connection per pass so one large account cannot starve other orgs.
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.conversation_identity
  ADD COLUMN IF NOT EXISTS avatar_data_url text,
  ADD COLUMN IF NOT EXISTS avatar_synced_at timestamptz,
  ADD COLUMN IF NOT EXISTS avatar_first_attempt_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conname = 'conversation_identity_avatar_data_url_check'
      AND conrelid = 'ludy_kernel.conversation_identity'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.conversation_identity
      ADD CONSTRAINT conversation_identity_avatar_data_url_check
      CHECK (
        avatar_data_url IS NULL
        OR (
          pg_catalog.octet_length(avatar_data_url) <= 131072
          AND avatar_data_url ~ '^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$'
        )
      );
  END IF;
END $$;

GRANT UPDATE (avatar_data_url, avatar_synced_at, avatar_first_attempt_at) ON ludy_kernel.conversation_identity TO ludy_tenant;

CREATE INDEX IF NOT EXISTS conversation_identity_name_due_idx
  ON ludy_kernel.conversation_identity (org_id, provider, account_scope, profile_requested_at ASC NULLS FIRST, created_at, id)
  WHERE display_name IS NULL
    AND profile_checked_at IS NULL
    AND erased_at IS NULL
    AND external_user_id NOT LIKE 'commenter:%'
    AND external_user_id !~ '^erased:k1:[0-9a-f]{64}$';

CREATE INDEX IF NOT EXISTS conversation_identity_avatar_due_idx
  ON ludy_kernel.conversation_identity (org_id, provider, account_scope, profile_requested_at ASC NULLS FIRST, created_at, id)
  WHERE avatar_synced_at IS NULL
    AND erased_at IS NULL
    AND external_user_id NOT LIKE 'commenter:%'
    AND external_user_id !~ '^erased:k1:[0-9a-f]{64}$';

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_identity_erased_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_pid int := pg_catalog.pg_backend_pid();
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_actor text;
  v_org uuid;
  v_user uuid;
  v_is_tomb_key boolean;
  v_peer_max timestamptz;
BEGIN
  -- Genuine unsealed maintenance sessions (no sealed context, no legacy org/user GUC, no context advisory lock)
  -- are not restricted; a transaction that entered a context and cleared its GUCs still holds the advisory lock
  -- and is refused.
  IF v_ctx IS NULL THEN
    IF nullif(pg_catalog.current_setting('ludy.org_id', true), '') IS NOT NULL
       OR nullif(pg_catalog.current_setting('ludy.user_id', true), '') IS NOT NULL
       OR EXISTS (
         SELECT 1 FROM pg_catalog.pg_locks l
         WHERE l.locktype = 'advisory'
           AND l.classid = 1280656473::oid
           AND l.objid = v_pid::oid
           AND l.objsubid = 2
           AND l.pid = v_pid
           AND l.granted
       ) THEN
      RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  v_actor := v_ctx ->> 'actor';
  v_org := (v_ctx ->> 'org')::uuid;
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.org_id IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.org_id IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF v_actor = 'user' THEN
    v_user := (v_ctx ->> 'user')::uuid;
    IF NOT EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      JOIN ludy_kernel.user_account u ON u.id = m.user_id
      WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin') AND u.disabled_at IS NULL
    ) THEN
      RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  ELSIF v_actor IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.erased_at IS NOT NULL OR NEW.external_user_id ~ '^erased:k1:[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF EXISTS (
      SELECT 1 FROM ludy_kernel.conversation c
      WHERE c.org_id = OLD.org_id AND c.identity_id = OLD.id
    ) OR EXISTS (
      SELECT 1 FROM ludy_kernel.conversation_message m
      WHERE m.org_id = OLD.org_id AND m.author_identity_id = OLD.id
    ) THEN
      RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.account_scope IS DISTINCT FROM OLD.account_scope
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NEW.erased_at IS NOT NULL AND (NEW.avatar_data_url IS NOT NULL OR NEW.avatar_synced_at IS NOT NULL OR NEW.avatar_first_attempt_at IS NOT NULL) THEN
    RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  v_is_tomb_key := OLD.external_user_id ~ '^erased:k1:[0-9a-f]{64}$';

  IF OLD.external_user_id IS DISTINCT FROM NEW.external_user_id THEN
    IF v_is_tomb_key
       OR NEW.erased_at IS NULL
       OR NEW.erased_at < v_now - interval '5 minutes'
       OR NEW.erased_at > v_now + interval '5 minutes'
       OR NEW.display_name IS NOT NULL
       OR NEW.party_id IS NOT NULL
       OR NEW.avatar_data_url IS NOT NULL
       OR NEW.avatar_synced_at IS NOT NULL
       OR NEW.avatar_first_attempt_at IS NOT NULL
       OR EXISTS (
         SELECT 1 FROM ludy_kernel.conversation c
         WHERE c.org_id = OLD.org_id AND c.identity_id = OLD.id
       )
       OR EXISTS (
         SELECT 1 FROM ludy_kernel.conversation_message m
         WHERE m.org_id = OLD.org_id AND m.author_identity_id = OLD.id
       )
       OR NEW.external_user_id IS DISTINCT FROM (
         'erased:' || ludy_kernel.conversation_identity_hash(OLD.provider, OLD.external_user_id)
       ) THEN
      RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    NEW.erased_at := GREATEST(v_now, COALESCE(OLD.erased_at, v_now));
  ELSIF OLD.erased_at IS DISTINCT FROM NEW.erased_at
        OR (
          v_is_tomb_key
          AND NEW.erased_at IS NOT NULL
          AND OLD.erased_at IS NOT NULL
          AND OLD.external_user_id IS NOT DISTINCT FROM NEW.external_user_id
          AND (
            NEW.display_name IS DISTINCT FROM OLD.display_name
            OR NEW.party_id IS DISTINCT FROM OLD.party_id
            OR NEW.avatar_data_url IS DISTINCT FROM OLD.avatar_data_url
            OR NEW.avatar_synced_at IS DISTINCT FROM OLD.avatar_synced_at
            OR NEW.avatar_first_attempt_at IS DISTINCT FROM OLD.avatar_first_attempt_at
          )
        ) THEN
    IF NEW.erased_at IS NOT NULL AND (OLD.erased_at IS NULL OR v_is_tomb_key) THEN
      IF (
           v_is_tomb_key
           AND (
             NEW.display_name IS NOT NULL
             OR NEW.party_id IS NOT NULL
             OR NEW.avatar_data_url IS NOT NULL
             OR NEW.avatar_synced_at IS NOT NULL
             OR NEW.avatar_first_attempt_at IS NOT NULL
           )
         )
         OR NEW.erased_at < v_now - interval '5 minutes' THEN
        RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      IF v_is_tomb_key AND NEW.erased_at > GREATEST(v_now, COALESCE(OLD.erased_at, v_now)) THEN
        SELECT pg_catalog.max(p.erased_at) INTO v_peer_max
        FROM ludy_kernel.conversation_identity p
        WHERE p.org_id = OLD.org_id
          AND p.provider = OLD.provider
          AND p.account_scope = OLD.account_scope
          AND p.id <> OLD.id
          AND p.erased_at IS NOT NULL
          AND p.erased_at >= NEW.erased_at
          AND ('erased:' || ludy_kernel.conversation_identity_hash(p.provider, p.external_user_id)) = OLD.external_user_id;
        IF v_peer_max IS NOT NULL THEN
          NEW.erased_at := LEAST(NEW.erased_at, v_peer_max);
        ELSIF NEW.erased_at > v_now + interval '5 minutes' THEN
          RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
        ELSE
          NEW.erased_at := GREATEST(v_now, COALESCE(OLD.erased_at, v_now));
        END IF;
      ELSIF NOT v_is_tomb_key AND NEW.erased_at > v_now + interval '5 minutes' THEN
        RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
      ELSE
        NEW.erased_at := GREATEST(v_now, COALESCE(OLD.erased_at, v_now));
      END IF;
    ELSIF OLD.erased_at IS NOT NULL AND NEW.erased_at IS NULL THEN
      IF v_actor IS DISTINCT FROM 'system'
         OR NEW.display_name IS DISTINCT FROM OLD.display_name
         OR NEW.party_id IS DISTINCT FROM OLD.party_id
         OR NEW.avatar_data_url IS DISTINCT FROM OLD.avatar_data_url
         OR NEW.avatar_synced_at IS DISTINCT FROM OLD.avatar_synced_at
         OR NEW.avatar_first_attempt_at IS DISTINCT FROM OLD.avatar_first_attempt_at THEN
        RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
    ELSE
      RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF OLD.erased_at IS NOT NULL OR v_is_tomb_key THEN
    IF OLD.external_user_id IS NOT DISTINCT FROM NEW.external_user_id THEN
      IF (
           (NEW.display_name IS DISTINCT FROM OLD.display_name AND (NEW.display_name IS NOT NULL OR NOT v_is_tomb_key OR OLD.erased_at IS NOT NULL))
           OR (NEW.party_id IS DISTINCT FROM OLD.party_id AND (NEW.party_id IS NOT NULL OR NOT v_is_tomb_key OR OLD.erased_at IS NOT NULL))
           OR (NEW.avatar_data_url IS DISTINCT FROM OLD.avatar_data_url AND (NEW.avatar_data_url IS NOT NULL OR NOT v_is_tomb_key OR OLD.erased_at IS NOT NULL))
           OR (NEW.avatar_synced_at IS DISTINCT FROM OLD.avatar_synced_at AND (NEW.avatar_synced_at IS NOT NULL OR NOT v_is_tomb_key OR OLD.erased_at IS NOT NULL))
           OR (NEW.avatar_first_attempt_at IS DISTINCT FROM OLD.avatar_first_attempt_at AND (NEW.avatar_first_attempt_at IS NOT NULL OR NOT v_is_tomb_key OR OLD.erased_at IS NOT NULL))
           OR NEW.profile_checked_at IS DISTINCT FROM OLD.profile_checked_at
           OR NEW.profile_requested_at IS DISTINCT FROM OLD.profile_requested_at
         ) THEN
        IF NOT (
          v_is_tomb_key
          AND NEW.erased_at IS NOT NULL
          AND NEW.display_name IS NULL
          AND NEW.party_id IS NULL
          AND NEW.avatar_data_url IS NULL
          AND NEW.avatar_synced_at IS NULL
          AND NEW.avatar_first_attempt_at IS NULL
          AND NEW.profile_checked_at IS NOT DISTINCT FROM OLD.profile_checked_at
          AND NEW.profile_requested_at IS NOT DISTINCT FROM OLD.profile_requested_at
        ) THEN
          RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
        END IF;
      END IF;
    ELSIF NEW.profile_checked_at IS DISTINCT FROM OLD.profile_checked_at
          OR NEW.profile_requested_at IS DISTINCT FROM OLD.profile_requested_at THEN
      RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_sync_due(
  p_history_providers text[],
  p_profile_providers text[],
  p_history_stale_minutes integer,
  p_limit integer
)
RETURNS TABLE (kind text, org_id uuid, connection_id uuid, identity_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CONVERSATION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  (SELECT 'history'::text, c.org_id, c.id, NULL::uuid
   FROM ludy_kernel.channel_connection c
   JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active'
   WHERE c.provider = ANY (p_history_providers) AND c.status = 'active'
     AND (
       (c.history_next_at IS NOT NULL AND c.history_next_at <= pg_catalog.now())
       OR (c.history_next_at IS NULL AND (c.history_synced_at IS NULL OR c.history_synced_at < pg_catalog.now() - pg_catalog.make_interval(mins => p_history_stale_minutes)))
     )
     AND (
       c.history_requested_at IS NULL
       OR c.history_requested_at < pg_catalog.now() - interval '30 minutes'
       OR (c.history_next_at IS NOT NULL AND c.history_synced_at IS NOT NULL AND c.history_synced_at >= c.history_requested_at)
     )
   ORDER BY c.history_synced_at NULLS FIRST, c.id
   LIMIT LEAST(GREATEST(p_limit, 1), 200))
  UNION ALL
  (SELECT 'profile'::text, d.org_id, d.connection_id, d.identity_id
   FROM (
     SELECT DISTINCT ON (s.org_id, s.identity_id)
            s.org_id,
            s.connection_id,
            s.identity_id,
            s.prio,
            s.conn_rn,
            s.profile_requested_at,
            s.created_at
     FROM (
       SELECT cc.org_id,
              cc.id AS connection_id,
              p.identity_id,
              p.prio,
              p.conn_rn,
              p.profile_requested_at,
              p.created_at
       FROM (
         SELECT c.org_id,
                c.id,
                c.provider,
                COALESCE(NULLIF(pg_catalog.btrim(c.external_account_id), ''), c.id::text) AS scope_key
         FROM ludy_kernel.channel_connection c
         JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active'
         WHERE c.status = 'active'
           AND c.provider = ANY (p_profile_providers)
       ) cc
       CROSS JOIN LATERAL (
         SELECT cand.identity_id,
                cand.prio,
                cand.profile_requested_at,
                cand.created_at,
                pg_catalog.row_number() OVER (
                  ORDER BY cand.prio, cand.profile_requested_at ASC NULLS FIRST, cand.created_at ASC, cand.identity_id ASC
                ) AS conn_rn
         FROM (
           (SELECT 0 AS prio, i.id AS identity_id, i.profile_requested_at, i.created_at
            FROM ludy_kernel.conversation_identity i
            WHERE i.org_id = cc.org_id
              AND i.provider = cc.provider
              AND i.account_scope = cc.scope_key
              AND i.display_name IS NULL
              AND i.profile_checked_at IS NULL
              AND i.erased_at IS NULL
              AND i.external_user_id !~ '^erased:k1:[0-9a-f]{64}$'
              AND i.external_user_id NOT LIKE 'commenter:%'
              AND (i.profile_requested_at IS NULL OR i.profile_requested_at < pg_catalog.now() - interval '10 minutes')
              AND (
                EXISTS (
                  SELECT 1 FROM ludy_kernel.conversation c2
                  WHERE c2.org_id = cc.org_id AND c2.identity_id = i.id AND c2.channel_connection_id = cc.id
                )
                OR EXISTS (
                  SELECT 1 FROM ludy_kernel.conversation_message m2
                  WHERE m2.org_id = cc.org_id AND m2.author_identity_id = i.id AND m2.channel_connection_id = cc.id
                )
              )
              AND NOT EXISTS (
                SELECT 1 FROM ludy_kernel.party ip
                WHERE ip.org_id = cc.org_id AND ip.id = i.party_id AND ip.erased_at IS NOT NULL
              )
              AND NOT EXISTS (
                SELECT 1 FROM ludy_kernel.conversation ce
                JOIN ludy_kernel.party cp ON cp.org_id = ce.org_id AND cp.id = ce.party_id
                WHERE ce.org_id = cc.org_id AND ce.identity_id = i.id AND cp.erased_at IS NOT NULL
              )
            ORDER BY i.profile_requested_at ASC NULLS FIRST, i.created_at ASC, i.id ASC
            LIMIT 5)
           UNION ALL
           (SELECT 0 AS prio, i.id AS identity_id, i.profile_requested_at, i.created_at
            FROM ludy_kernel.conversation_identity i
            WHERE i.org_id = cc.org_id
              AND i.provider = cc.provider
              AND i.account_scope = ''
              AND i.display_name IS NULL
              AND i.profile_checked_at IS NULL
              AND i.erased_at IS NULL
              AND i.external_user_id !~ '^erased:k1:[0-9a-f]{64}$'
              AND i.external_user_id NOT LIKE 'commenter:%'
              AND (i.profile_requested_at IS NULL OR i.profile_requested_at < pg_catalog.now() - interval '10 minutes')
              AND (
                EXISTS (
                  SELECT 1 FROM ludy_kernel.conversation c2
                  WHERE c2.org_id = cc.org_id AND c2.identity_id = i.id AND c2.channel_connection_id = cc.id
                )
                OR EXISTS (
                  SELECT 1 FROM ludy_kernel.conversation_message m2
                  WHERE m2.org_id = cc.org_id AND m2.author_identity_id = i.id AND m2.channel_connection_id = cc.id
                )
              )
              AND NOT EXISTS (
                SELECT 1 FROM ludy_kernel.party ip
                WHERE ip.org_id = cc.org_id AND ip.id = i.party_id AND ip.erased_at IS NOT NULL
              )
              AND NOT EXISTS (
                SELECT 1 FROM ludy_kernel.conversation ce
                JOIN ludy_kernel.party cp ON cp.org_id = ce.org_id AND cp.id = ce.party_id
                WHERE ce.org_id = cc.org_id AND ce.identity_id = i.id AND cp.erased_at IS NOT NULL
              )
            ORDER BY i.profile_requested_at ASC NULLS FIRST, i.created_at ASC, i.id ASC
            LIMIT 5)
           UNION ALL
           (SELECT 1 AS prio, i.id AS identity_id, i.profile_requested_at, i.created_at
            FROM ludy_kernel.conversation_identity i
            WHERE i.org_id = cc.org_id
              AND i.provider = cc.provider
              AND i.account_scope = cc.scope_key
              AND i.avatar_synced_at IS NULL
              AND NOT (i.display_name IS NULL AND i.profile_checked_at IS NULL)
              AND i.erased_at IS NULL
              AND i.external_user_id !~ '^erased:k1:[0-9a-f]{64}$'
              AND i.external_user_id NOT LIKE 'commenter:%'
              AND (i.profile_requested_at IS NULL OR i.profile_requested_at < pg_catalog.now() - interval '10 minutes')
              AND (
                EXISTS (
                  SELECT 1 FROM ludy_kernel.conversation c2
                  WHERE c2.org_id = cc.org_id AND c2.identity_id = i.id AND c2.channel_connection_id = cc.id
                )
                OR EXISTS (
                  SELECT 1 FROM ludy_kernel.conversation_message m2
                  WHERE m2.org_id = cc.org_id AND m2.author_identity_id = i.id AND m2.channel_connection_id = cc.id
                )
              )
              AND NOT EXISTS (
                SELECT 1 FROM ludy_kernel.party ip
                WHERE ip.org_id = cc.org_id AND ip.id = i.party_id AND ip.erased_at IS NOT NULL
              )
              AND NOT EXISTS (
                SELECT 1 FROM ludy_kernel.conversation ce
                JOIN ludy_kernel.party cp ON cp.org_id = ce.org_id AND cp.id = ce.party_id
                WHERE ce.org_id = cc.org_id AND ce.identity_id = i.id AND cp.erased_at IS NOT NULL
              )
            ORDER BY i.profile_requested_at ASC NULLS FIRST, i.created_at ASC, i.id ASC
            LIMIT 5)
           UNION ALL
           (SELECT 1 AS prio, i.id AS identity_id, i.profile_requested_at, i.created_at
            FROM ludy_kernel.conversation_identity i
            WHERE i.org_id = cc.org_id
              AND i.provider = cc.provider
              AND i.account_scope = ''
              AND i.avatar_synced_at IS NULL
              AND NOT (i.display_name IS NULL AND i.profile_checked_at IS NULL)
              AND i.erased_at IS NULL
              AND i.external_user_id !~ '^erased:k1:[0-9a-f]{64}$'
              AND i.external_user_id NOT LIKE 'commenter:%'
              AND (i.profile_requested_at IS NULL OR i.profile_requested_at < pg_catalog.now() - interval '10 minutes')
              AND (
                EXISTS (
                  SELECT 1 FROM ludy_kernel.conversation c2
                  WHERE c2.org_id = cc.org_id AND c2.identity_id = i.id AND c2.channel_connection_id = cc.id
                )
                OR EXISTS (
                  SELECT 1 FROM ludy_kernel.conversation_message m2
                  WHERE m2.org_id = cc.org_id AND m2.author_identity_id = i.id AND m2.channel_connection_id = cc.id
                )
              )
              AND NOT EXISTS (
                SELECT 1 FROM ludy_kernel.party ip
                WHERE ip.org_id = cc.org_id AND ip.id = i.party_id AND ip.erased_at IS NOT NULL
              )
              AND NOT EXISTS (
                SELECT 1 FROM ludy_kernel.conversation ce
                JOIN ludy_kernel.party cp ON cp.org_id = ce.org_id AND cp.id = ce.party_id
                WHERE ce.org_id = cc.org_id AND ce.identity_id = i.id AND cp.erased_at IS NOT NULL
              )
            ORDER BY i.profile_requested_at ASC NULLS FIRST, i.created_at ASC, i.id ASC
            LIMIT 5)
         ) cand
         ORDER BY cand.prio, cand.profile_requested_at ASC NULLS FIRST, cand.created_at ASC, cand.identity_id ASC
         LIMIT 5
       ) p
     ) s
     ORDER BY s.org_id, s.identity_id, s.prio, s.conn_rn, s.connection_id
   ) d
   ORDER BY d.prio, d.conn_rn, d.profile_requested_at ASC NULLS FIRST, d.created_at ASC, d.identity_id ASC
   LIMIT LEAST(GREATEST(p_limit, 1), 200));
END $$;

-- Sealed-context owner-only PDPL erasure helper (#11991): clears cached customer avatars on conversation identities
-- linked to erased person parties (either via conversation_identity.party_id or conversation.party_id) and stamps
-- avatar_synced_at so background backfill never re-downloads an erased person's photo.
CREATE OR REPLACE FUNCTION ludy_kernel.personal_data_erase_conversation_avatars(
  p_party_ids uuid[]
) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_party_ids uuid[] := COALESCE(p_party_ids, ARRAY[]::uuid[]);
  v_cleared integer := 0;
BEGIN
  IF v_org IS NULL
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user'
     OR (ludy_kernel.ctx_verified() ->> 'role') IS DISTINCT FROM 'owner' THEN
    RAISE EXCEPTION 'PERSONAL_DATA_OWNER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF pg_catalog.cardinality(v_party_ids) = 0 THEN
    RETURN 0;
  END IF;
  WITH updated AS (
    UPDATE ludy_kernel.conversation_identity i
       SET avatar_data_url = NULL,
           avatar_synced_at = COALESCE(i.avatar_synced_at, pg_catalog.clock_timestamp()),
           updated_at = pg_catalog.clock_timestamp()
      FROM ludy_kernel.conversation_identity o
     WHERE o.org_id = i.org_id
       AND o.id = i.id
       AND i.org_id = v_org
       AND i.erased_at IS NULL
       AND i.external_user_id !~ '^erased:k1:[0-9a-f]{64}$'
       AND (i.avatar_data_url IS NOT NULL OR i.avatar_synced_at IS NULL)
       AND (
         EXISTS (
           SELECT 1 FROM ludy_kernel.party lp
           WHERE lp.org_id = v_org
             AND lp.id = i.party_id
             AND lp.kind = 'person'
             AND lp.id = ANY (v_party_ids)
         )
         OR EXISTS (
           SELECT 1
           FROM ludy_kernel.conversation c
           JOIN ludy_kernel.party lp
             ON lp.org_id = v_org
            AND lp.id = c.party_id
            AND lp.kind = 'person'
            AND lp.id = ANY (v_party_ids)
           WHERE c.org_id = v_org
             AND c.identity_id = i.id
         )
       )
     RETURNING (o.avatar_data_url IS NOT NULL) AS had_avatar
  )
  SELECT pg_catalog.count(*) FILTER (WHERE had_avatar) INTO v_cleared FROM updated;
  RETURN COALESCE(v_cleared, 0);
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.conversation_identity_erased_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_sync_due(text[], text[], integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION ludy_kernel.personal_data_erase_conversation_avatars(uuid[]) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_identity_erased_guard() FROM %I', v_role);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_sync_due(text[], text[], integer, integer) FROM %I', v_role);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.personal_data_erase_conversation_avatars(uuid[]) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_sync_due(text[], text[], integer, integer) TO ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_kernel.personal_data_erase_conversation_avatars(uuid[]) TO ludy_app;
