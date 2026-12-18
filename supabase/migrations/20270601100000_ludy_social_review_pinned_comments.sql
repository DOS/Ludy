-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Social: pinned and resolvable feedback comments on public client review links (#9796, docs/plan/social.md §4 L375, L377).
-- Idempotent; applied files stay untouched.
--
-- ludy_social.review_feedback  gains optional media pin coordinates (file_id, pin_x, pin_y, pin_timestamp_ms) written once
--                              by the public review definers, plus internal resolution metadata (resolved_at, resolved_by)
--                              written only by authenticated org editors+ through Runtime.execute() (social.review.resolve
--                              and social.review.reopen). Column grants for ludy_tenant expand from (reply_body, replied_by,
--                              replied_at) to also include (resolved_at, resolved_by); client-submitted fields and pin
--                              coordinates stay immutable for every role via review_feedback_reply_guard().
--
-- review_link_view(token)      and review_plan_page(link) project acceptsFeedback plus each feedback item's id, pin
--                              ({ fileId, x, y, timestampMs } or null) and resolvedAt (never resolved_by or member PII).
-- review_feedback_add(...)     and review_plan_feedback_add(...) now also refuse already-published or archived posts cleanly.
-- review_feedback_add_pinned(...) and review_plan_feedback_add_pinned(...) validate pin bounds and post media ownership
--                              strictly server-side while delegating token + org_app_on('social') checks to
--                              ludy_social.review_link_by_token(text, boolean).
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Pin and resolution columns on ludy_social.review_feedback
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_social.review_feedback ADD COLUMN IF NOT EXISTS file_id uuid;
ALTER TABLE ludy_social.review_feedback ADD COLUMN IF NOT EXISTS pin_x real;
ALTER TABLE ludy_social.review_feedback ADD COLUMN IF NOT EXISTS pin_y real;
ALTER TABLE ludy_social.review_feedback ADD COLUMN IF NOT EXISTS pin_timestamp_ms integer;
ALTER TABLE ludy_social.review_feedback ADD COLUMN IF NOT EXISTS resolved_at timestamptz;
ALTER TABLE ludy_social.review_feedback ADD COLUMN IF NOT EXISTS resolved_by uuid;

-- NOT VALID then VALIDATE CONSTRAINT so existing rows are checked without holding an ACCESS EXCLUSIVE scan lock.
-- BETWEEN refuses NaN (greater than every finite number in PostgreSQL) and +/-Infinity.
DO $$
BEGIN
  -- Matches comment_pin FK (no ON DELETE): org_purge deletes review_feedback before ludy_kernel.file.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_social.review_feedback'::pg_catalog.regclass AND conname = 'review_feedback_file_fk'
  ) THEN
    ALTER TABLE ludy_social.review_feedback ADD CONSTRAINT review_feedback_file_fk
      FOREIGN KEY (org_id, file_id) REFERENCES ludy_kernel.file (org_id, id) NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_social.review_feedback'::pg_catalog.regclass AND conname = 'review_feedback_pin_xy_check'
  ) THEN
    ALTER TABLE ludy_social.review_feedback ADD CONSTRAINT review_feedback_pin_xy_check
      CHECK (
        (pin_x IS NULL AND pin_y IS NULL)
        OR (pin_x IS NOT NULL AND pin_y IS NOT NULL AND pin_x BETWEEN 0 AND 1 AND pin_y BETWEEN 0 AND 1)
      ) NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_social.review_feedback'::pg_catalog.regclass AND conname = 'review_feedback_pin_timestamp_check'
  ) THEN
    ALTER TABLE ludy_social.review_feedback ADD CONSTRAINT review_feedback_pin_timestamp_check
      CHECK (pin_timestamp_ms IS NULL OR pin_timestamp_ms BETWEEN 0 AND 86400000) NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_social.review_feedback'::pg_catalog.regclass AND conname = 'review_feedback_pin_check'
  ) THEN
    ALTER TABLE ludy_social.review_feedback ADD CONSTRAINT review_feedback_pin_check
      CHECK (
        (file_id IS NULL AND pin_x IS NULL AND pin_timestamp_ms IS NULL)
        OR (file_id IS NOT NULL AND (pin_x IS NULL) <> (pin_timestamp_ms IS NULL))
      ) NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_social.review_feedback'::pg_catalog.regclass AND conname = 'review_feedback_resolved_check'
  ) THEN
    ALTER TABLE ludy_social.review_feedback ADD CONSTRAINT review_feedback_resolved_check
      CHECK ((resolved_at IS NULL) = (resolved_by IS NULL)) NOT VALID;
  END IF;
END $$;

ALTER TABLE ludy_social.review_feedback VALIDATE CONSTRAINT review_feedback_file_fk;
ALTER TABLE ludy_social.review_feedback VALIDATE CONSTRAINT review_feedback_pin_xy_check;
ALTER TABLE ludy_social.review_feedback VALIDATE CONSTRAINT review_feedback_pin_timestamp_check;
ALTER TABLE ludy_social.review_feedback VALIDATE CONSTRAINT review_feedback_pin_check;
ALTER TABLE ludy_social.review_feedback VALIDATE CONSTRAINT review_feedback_resolved_check;

CREATE INDEX IF NOT EXISTS review_feedback_file_idx
  ON ludy_social.review_feedback (org_id, file_id)
  WHERE file_id IS NOT NULL;

-- Members read feedback, write team replies, and resolve/reopen feedback; client fields and pins stay write-once.
GRANT UPDATE (resolved_at, resolved_by) ON ludy_social.review_feedback TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 2. Guard trigger: immutable client fields + pin coordinates, stamped reply & resolve
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_social.review_feedback_reply_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (
    NEW.org_id, NEW.id, NEW.link_id, NEW.post_id, NEW.reviewer_name, NEW.verdict, NEW.body, NEW.changed, NEW.created_at,
    NEW.file_id, NEW.pin_x, NEW.pin_y, NEW.pin_timestamp_ms
  ) IS DISTINCT FROM (
    OLD.org_id, OLD.id, OLD.link_id, OLD.post_id, OLD.reviewer_name, OLD.verdict, OLD.body, OLD.changed, OLD.created_at,
    OLD.file_id, OLD.pin_x, OLD.pin_y, OLD.pin_timestamp_ms
  ) THEN
    RAISE EXCEPTION 'REVIEW_FEEDBACK_CLIENT_FIELDS' USING ERRCODE = '42501';
  END IF;
  IF NEW.reply_body IS NOT NULL
     AND (NEW.reply_body, NEW.replied_by, NEW.replied_at) IS DISTINCT FROM (OLD.reply_body, OLD.replied_by, OLD.replied_at)
     AND NEW.replied_by IS DISTINCT FROM ludy_kernel.ctx_user_id() THEN
    RAISE EXCEPTION 'REVIEW_REPLY_AUTHOR' USING ERRCODE = '42501';
  END IF;
  IF NEW.reply_body IS NOT NULL
     AND (NEW.reply_body, NEW.replied_by, NEW.replied_at) IS DISTINCT FROM (OLD.reply_body, OLD.replied_by, OLD.replied_at) THEN
    NEW.replied_at := pg_catalog.now();
  END IF;
  IF NEW.resolved_by IS NOT NULL
     AND (NEW.resolved_at, NEW.resolved_by) IS DISTINCT FROM (OLD.resolved_at, OLD.resolved_by)
     AND NEW.resolved_by IS DISTINCT FROM ludy_kernel.ctx_user_id() THEN
    RAISE EXCEPTION 'REVIEW_RESOLVE_AUTHOR' USING ERRCODE = '42501';
  END IF;
  IF NEW.resolved_by IS NOT NULL
     AND (NEW.resolved_at, NEW.resolved_by) IS DISTINCT FROM (OLD.resolved_at, OLD.resolved_by) THEN
    NEW.resolved_at := pg_catalog.now();
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_social.review_feedback_reply_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- ---------------------------------------------------------------------------
-- 3. Internal helpers for post-open check and server-side media pin validation
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_social.review_post_accepts_feedback(p_org uuid, p_post uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM ludy_social.post p
    WHERE p.org_id = p_org
      AND p.id = p_post
      AND p.archived_at IS NULL
      AND p.status NOT IN ('cancelled', 'published')
      AND (
        NOT EXISTS (SELECT 1 FROM ludy_social.post_variant v WHERE v.org_id = p.org_id AND v.post_id = p.id)
        OR EXISTS (
          SELECT 1 FROM ludy_social.post_variant v
          WHERE v.org_id = p.org_id AND v.post_id = p.id AND v.status NOT IN ('published', 'removed', 'cancelled')
        )
      )
  )
$$;
REVOKE ALL ON FUNCTION ludy_social.review_post_accepts_feedback(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_social.review_assert_post_open(p_org uuid, p_post uuid)
RETURNS void LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_status text;
  v_archived_at timestamptz;
BEGIN
  SELECT p.status, p.archived_at INTO v_status, v_archived_at
  FROM ludy_social.post p
  WHERE p.org_id = p_org AND p.id = p_post;
  IF NOT FOUND OR v_status = 'cancelled' OR v_archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'this post is no longer in the plan' USING ERRCODE = '55000';
  END IF;
  IF v_status = 'published' THEN
    RAISE EXCEPTION 'REVIEW_POST_PUBLISHED' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM ludy_social.post_variant v WHERE v.org_id = p_org AND v.post_id = p_post)
     AND NOT EXISTS (
       SELECT 1 FROM ludy_social.post_variant v
       WHERE v.org_id = p_org AND v.post_id = p_post AND v.status NOT IN ('published', 'removed', 'cancelled')
     ) THEN
    IF EXISTS (
      SELECT 1 FROM ludy_social.post_variant v
      WHERE v.org_id = p_org AND v.post_id = p_post AND v.status = 'published'
    ) THEN
      RAISE EXCEPTION 'REVIEW_POST_PUBLISHED' USING ERRCODE = '55000';
    END IF;
    RAISE EXCEPTION 'this post is no longer in the plan' USING ERRCODE = '55000';
  END IF;
END $$;
REVOKE ALL ON FUNCTION ludy_social.review_assert_post_open(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_social.review_assert_pin_valid(
  p_org uuid,
  p_post uuid,
  p_file uuid,
  p_x real,
  p_y real,
  p_timestamp_ms integer
) RETURNS void LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_mime text;
BEGIN
  IF p_file IS NULL THEN
    IF p_x IS NOT NULL OR p_y IS NOT NULL OR p_timestamp_ms IS NOT NULL THEN
      RAISE EXCEPTION 'REVIEW_PIN_INVALID' USING ERRCODE = '22023';
    END IF;
    RETURN;
  END IF;
  IF NOT (
    (p_x IS NOT NULL AND p_y IS NOT NULL AND p_timestamp_ms IS NULL AND p_x BETWEEN 0 AND 1 AND p_y BETWEEN 0 AND 1)
    OR (p_timestamp_ms IS NOT NULL AND p_x IS NULL AND p_y IS NULL AND p_timestamp_ms BETWEEN 0 AND 86400000)
  ) THEN
    RAISE EXCEPTION 'REVIEW_PIN_INVALID' USING ERRCODE = '22023';
  END IF;
  -- Only a file currently shown by at least one active (non-cancelled, non-removed) channel of this post.
  IF NOT EXISTS (
    SELECT 1 FROM ludy_social.post_variant v
    WHERE v.org_id = p_org AND v.post_id = p_post AND v.status NOT IN ('cancelled', 'removed')
      AND (
        (pg_catalog.jsonb_typeof(v.media) = 'array' AND v.media @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('fileId', p_file::text)))
        OR (pg_catalog.jsonb_typeof(v.media) IS DISTINCT FROM 'array' AND EXISTS (
          SELECT 1 FROM ludy_social.post_media m WHERE m.org_id = v.org_id AND m.post_id = v.post_id AND m.file_id = p_file))
      )
  ) THEN
    RAISE EXCEPTION 'REVIEW_PIN_FILE_NOT_IN_POST' USING ERRCODE = '22023';
  END IF;
  SELECT f.content_type INTO v_mime
  FROM ludy_kernel.file f
  WHERE f.org_id = p_org AND f.id = p_file;
  IF v_mime IS NULL THEN
    RAISE EXCEPTION 'REVIEW_PIN_FILE_NOT_IN_POST' USING ERRCODE = '22023';
  END IF;
  IF p_timestamp_ms IS NOT NULL AND v_mime NOT LIKE 'video/%' THEN
    RAISE EXCEPTION 'REVIEW_PIN_KIND_MISMATCH' USING ERRCODE = '22023';
  END IF;
  IF p_x IS NOT NULL AND v_mime NOT LIKE 'image/%' THEN
    RAISE EXCEPTION 'REVIEW_PIN_KIND_MISMATCH' USING ERRCODE = '22023';
  END IF;
END $$;
REVOKE ALL ON FUNCTION ludy_social.review_assert_pin_valid(uuid, uuid, uuid, real, real, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- ---------------------------------------------------------------------------
-- 4. Public page views: project acceptsFeedback, feedback.id, pin, and resolvedAt
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_social.review_plan_page(p_link ludy_social.review_link)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT pg_catalog.jsonb_build_object(
    'kind', 'plan',
    'org', (SELECT t.name FROM ludy_kernel.tenant t WHERE t.org_id = p_link.org_id),
    'expiresAt', p_link.expires_at,
    'from', p_link.plan_from,
    'to', p_link.plan_to,
    'posts', coalesce((
      SELECT pg_catalog.jsonb_agg(x.item ORDER BY x.at NULLS LAST, x.position)
      FROM (
        SELECT lp.position, CASE WHEN p.status = 'cancelled' THEN NULL ELSE w.at END AS at,
          CASE WHEN p.status = 'cancelled' THEN pg_catalog.jsonb_build_object('id', p.id, 'gone', true)
          ELSE pg_catalog.jsonb_build_object(
            'id', p.id,
            'gone', false,
            'at', w.at,
            'changed', ludy_social.review_content_key(p.org_id, p.id) <> lp.content_key,
            'acceptsFeedback', ludy_social.review_post_accepts_feedback(p.org_id, p.id),
            'body', CASE WHEN EXISTS (
                SELECT 1 FROM ludy_social.post_variant v
                WHERE v.org_id = p.org_id AND v.post_id = p.id AND v.status <> 'cancelled'
                  AND (CASE WHEN v.content_frozen THEN coalesce(v.body, '') ELSE coalesce(v.body, p.body) END) IS NOT DISTINCT FROM p.body
              ) THEN p.body END,
            'channels', coalesce((
              SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                'provider', v.provider,
                'channel', c.display_name,
                'status', v.status,
                'body', CASE WHEN (CASE WHEN v.content_frozen THEN coalesce(v.body, '') ELSE coalesce(v.body, p.body) END) IS DISTINCT FROM p.body
                             THEN CASE WHEN v.content_frozen THEN coalesce(v.body, '') ELSE coalesce(v.body, p.body) END END,
                'signature', CASE WHEN pg_catalog.jsonb_typeof(v.settings->'signature') = 'string' THEN v.settings->>'signature' END,
                'title', CASE WHEN v.content_frozen THEN v.title ELSE coalesce(v.title, p.title) END,
                'linkUrl', CASE WHEN v.content_frozen THEN v.link_url ELSE coalesce(v.link_url, p.link_url) END,
                'media', CASE WHEN pg_catalog.jsonb_typeof(v.media) = 'array' THEN coalesce((
                    SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('id', f.id, 'type', f.content_type) ORDER BY e.n)
                    FROM pg_catalog.jsonb_array_elements(v.media) WITH ORDINALITY e(item, n)
                    JOIN ludy_kernel.file f ON f.org_id = v.org_id AND f.id = CASE WHEN (e.item->>'fileId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (e.item->>'fileId')::uuid END
                  ), '[]'::jsonb)
                  ELSE coalesce((
                    SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('id', f.id, 'type', f.content_type) ORDER BY m.position)
                    FROM ludy_social.post_media m
                    JOIN ludy_kernel.file f ON f.org_id = m.org_id AND f.id = m.file_id
                    WHERE m.org_id = v.org_id AND m.post_id = v.post_id
                  ), '[]'::jsonb) END
              ) ORDER BY v.position, v.id)
              FROM ludy_social.post_variant v
              JOIN ludy_kernel.channel_connection c ON c.org_id = v.org_id AND c.id = v.channel_connection_id
              WHERE v.org_id = p.org_id AND v.post_id = p.id AND v.status <> 'cancelled'
            ), '[]'::jsonb),
            'answers', (SELECT pg_catalog.count(*)::int FROM ludy_social.review_feedback f
                        WHERE f.org_id = lp.org_id AND f.link_id = lp.link_id AND f.post_id = lp.post_id),
            'feedback', coalesce((
              SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                'id', f.id,
                'name', f.reviewer_name,
                'verdict', f.verdict,
                'body', f.body,
                'at', f.created_at,
                'reply', CASE WHEN f.reply_body IS NOT NULL THEN pg_catalog.jsonb_build_object('body', f.reply_body, 'at', f.replied_at) END,
                'pin', CASE WHEN f.file_id IS NOT NULL THEN pg_catalog.jsonb_build_object('fileId', f.file_id, 'x', f.pin_x, 'y', f.pin_y, 'timestampMs', f.pin_timestamp_ms) END,
                'resolvedAt', f.resolved_at
              ) ORDER BY f.created_at DESC)
              FROM (SELECT * FROM ludy_social.review_feedback f0
                    WHERE f0.org_id = lp.org_id AND f0.link_id = lp.link_id AND f0.post_id = lp.post_id
                    ORDER BY f0.created_at DESC LIMIT 20) f
            ), '[]'::jsonb)
          ) END AS item
        FROM ludy_social.review_link_post lp
        JOIN ludy_social.post p ON p.org_id = lp.org_id AND p.id = lp.post_id
        CROSS JOIN LATERAL (
          SELECT coalesce(pg_catalog.min(CASE WHEN v.status IN ('published', 'removed') THEN v.published_at
                                              ELSE coalesce(v.queue_slot_at, v.scheduled_at, p.scheduled_at) END), p.scheduled_at) AS at
          FROM ludy_social.post_variant v
          WHERE v.org_id = p.org_id AND v.post_id = p.id AND v.status <> 'cancelled'
        ) w
        WHERE lp.org_id = p_link.org_id AND lp.link_id = p_link.id
      ) x
    ), '[]'::jsonb)
  )
$$;
REVOKE ALL ON FUNCTION ludy_social.review_plan_page(ludy_social.review_link) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_social.review_link_view(p_token text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link ludy_social.review_link;
  v_post ludy_social.post;
BEGIN
  v_link := ludy_social.review_link_by_token(p_token, false);
  IF v_link.id IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_link.kind = 'plan' THEN
    RETURN ludy_social.review_plan_page(v_link) || pg_catalog.jsonb_build_object('brand', ludy_social.report_brand(v_link.org_id));
  END IF;
  SELECT p.* INTO v_post FROM ludy_social.post p WHERE p.org_id = v_link.org_id AND p.id = v_link.post_id;
  RETURN pg_catalog.jsonb_build_object(
    'org', (SELECT t.name FROM ludy_kernel.tenant t WHERE t.org_id = v_link.org_id),
    'brand', ludy_social.report_brand(v_link.org_id),
    'expiresAt', v_link.expires_at,
    'changed', ludy_social.review_content_key(v_link.org_id, v_link.post_id) <> v_link.content_key,
    'acceptsFeedback', ludy_social.review_post_accepts_feedback(v_link.org_id, v_link.post_id),
    'channels', coalesce((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'provider', v.provider,
        'channel', c.display_name,
        'status', v.status,
        'body', CASE WHEN v.content_frozen THEN coalesce(v.body, '') ELSE coalesce(v.body, v_post.body) END,
        'signature', CASE WHEN pg_catalog.jsonb_typeof(v.settings->'signature') = 'string' THEN v.settings->>'signature' END,
        'title', CASE WHEN v.content_frozen THEN v.title ELSE coalesce(v.title, v_post.title) END,
        'linkUrl', CASE WHEN v.content_frozen THEN v.link_url ELSE coalesce(v.link_url, v_post.link_url) END,
        'mediaCount', CASE WHEN pg_catalog.jsonb_typeof(v.media) = 'array' THEN pg_catalog.jsonb_array_length(v.media)
          ELSE (SELECT pg_catalog.count(*)::int FROM ludy_social.post_media m WHERE m.org_id = v.org_id AND m.post_id = v.post_id) END
      ) ORDER BY v.position, v.id)
      FROM ludy_social.post_variant v
      JOIN ludy_kernel.channel_connection c ON c.org_id = v.org_id AND c.id = v.channel_connection_id
      WHERE v.org_id = v_link.org_id AND v.post_id = v_link.post_id AND v.status <> 'cancelled'
    ), '[]'::jsonb),
    'feedback', coalesce((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'id', f.id,
        'name', f.reviewer_name,
        'verdict', f.verdict,
        'body', f.body,
        'at', f.created_at,
        'reply', CASE WHEN f.reply_body IS NOT NULL THEN pg_catalog.jsonb_build_object('body', f.reply_body, 'at', f.replied_at) END,
        'pin', CASE WHEN f.file_id IS NOT NULL THEN pg_catalog.jsonb_build_object('fileId', f.file_id, 'x', f.pin_x, 'y', f.pin_y, 'timestampMs', f.pin_timestamp_ms) END,
        'resolvedAt', f.resolved_at
      ) ORDER BY f.created_at DESC)
      FROM (SELECT * FROM ludy_social.review_feedback f0 WHERE f0.org_id = v_link.org_id AND f0.link_id = v_link.id ORDER BY f0.created_at DESC LIMIT 50) f
    ), '[]'::jsonb)
  );
END $$;
REVOKE ALL ON FUNCTION ludy_social.review_link_view(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_social.review_link_view(text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 5. Public feedback submission definers (unpinned + pinned, single-post + plan)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_social.review_feedback_add(p_token text, p_name text, p_verdict text, p_body text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link ludy_social.review_link;
  v_name text := pg_catalog.btrim(coalesce(p_name, ''));
  v_body text := nullif(pg_catalog.btrim(coalesce(p_body, '')), '');
  v_id uuid;
  v_event uuid;
BEGIN
  IF pg_catalog.length(v_name) NOT BETWEEN 1 AND 100 OR p_verdict IS NULL OR p_verdict NOT IN ('approved', 'changes_requested', 'comment')
     OR (v_body IS NOT NULL AND pg_catalog.length(v_body) > 2000) OR (p_verdict = 'comment' AND v_body IS NULL) THEN
    RAISE EXCEPTION 'invalid review feedback' USING ERRCODE = '22023';
  END IF;
  v_link := ludy_social.review_link_by_token(p_token, true);
  IF v_link.id IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_link.kind = 'plan' THEN
    RAISE EXCEPTION 'a plan link takes an answer per post' USING ERRCODE = '22023';
  END IF;
  PERFORM ludy_social.review_assert_post_open(v_link.org_id, v_link.post_id);
  IF (SELECT pg_catalog.count(*) FROM ludy_social.review_feedback f WHERE f.org_id = v_link.org_id AND f.link_id = v_link.id) >= 100 THEN
    RAISE EXCEPTION 'review link answer limit reached' USING ERRCODE = '54000';
  END IF;
  INSERT INTO ludy_social.review_feedback (org_id, link_id, post_id, reviewer_name, verdict, body, changed)
  VALUES (v_link.org_id, v_link.id, v_link.post_id, v_name, p_verdict, v_body,
          ludy_social.review_content_key(v_link.org_id, v_link.post_id) <> v_link.content_key)
  RETURNING id INTO v_id;
  INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
  VALUES (v_link.org_id, 'social.review.answered', pg_catalog.jsonb_build_object('post_id', v_link.post_id, 'feedback_id', v_id), 'system')
  RETURNING id INTO v_event;
  INSERT INTO ludy_kernel.outbox_pending (org_id, event_id) VALUES (v_link.org_id, v_event);
  PERFORM pg_catalog.pg_notify('ludy_outbox', '');
  RETURN pg_catalog.jsonb_build_object('recorded', true);
END $$;
REVOKE ALL ON FUNCTION ludy_social.review_feedback_add(text, text, text, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_social.review_feedback_add(text, text, text, text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_social.review_plan_feedback_add(p_token text, p_post uuid, p_name text, p_verdict text, p_body text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link ludy_social.review_link;
  v_item ludy_social.review_link_post;
  v_name text := pg_catalog.btrim(coalesce(p_name, ''));
  v_body text := nullif(pg_catalog.btrim(coalesce(p_body, '')), '');
  v_id uuid;
  v_event uuid;
BEGIN
  IF pg_catalog.length(v_name) NOT BETWEEN 1 AND 100 OR p_verdict IS NULL OR p_verdict NOT IN ('approved', 'changes_requested', 'comment')
     OR (v_body IS NOT NULL AND pg_catalog.length(v_body) > 2000) OR (p_verdict = 'comment' AND v_body IS NULL) THEN
    RAISE EXCEPTION 'invalid review feedback' USING ERRCODE = '22023';
  END IF;
  v_link := ludy_social.review_link_by_token(p_token, true);
  IF v_link.id IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_link.kind <> 'plan' OR p_post IS NULL THEN
    RAISE EXCEPTION 'not a post of this plan' USING ERRCODE = '22023';
  END IF;
  SELECT lp.* INTO v_item FROM ludy_social.review_link_post lp WHERE lp.org_id = v_link.org_id AND lp.link_id = v_link.id AND lp.post_id = p_post;
  IF v_item.id IS NULL THEN
    RAISE EXCEPTION 'not a post of this plan' USING ERRCODE = '22023';
  END IF;
  PERFORM ludy_social.review_assert_post_open(v_link.org_id, p_post);
  IF (SELECT pg_catalog.count(*) FROM ludy_social.review_feedback f WHERE f.org_id = v_link.org_id AND f.link_id = v_link.id AND f.post_id = p_post) >= 20 THEN
    RAISE EXCEPTION 'review link answer limit reached' USING ERRCODE = '54000';
  END IF;
  INSERT INTO ludy_social.review_feedback (org_id, link_id, post_id, reviewer_name, verdict, body, changed)
  VALUES (v_link.org_id, v_link.id, p_post, v_name, p_verdict, v_body,
          ludy_social.review_content_key(v_link.org_id, p_post) <> v_item.content_key)
  RETURNING id INTO v_id;
  INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
  VALUES (v_link.org_id, 'social.review.answered', pg_catalog.jsonb_build_object('post_id', p_post, 'feedback_id', v_id), 'system')
  RETURNING id INTO v_event;
  INSERT INTO ludy_kernel.outbox_pending (org_id, event_id) VALUES (v_link.org_id, v_event);
  PERFORM pg_catalog.pg_notify('ludy_outbox', '');
  RETURN pg_catalog.jsonb_build_object('recorded', true);
END $$;
REVOKE ALL ON FUNCTION ludy_social.review_plan_feedback_add(text, uuid, text, text, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_social.review_plan_feedback_add(text, uuid, text, text, text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_social.review_feedback_add_pinned(
  p_token text,
  p_name text,
  p_verdict text,
  p_body text,
  p_file uuid,
  p_pin_x real,
  p_pin_y real,
  p_pin_timestamp_ms integer
) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link ludy_social.review_link;
  v_name text := pg_catalog.btrim(coalesce(p_name, ''));
  v_body text := nullif(pg_catalog.btrim(coalesce(p_body, '')), '');
  v_id uuid;
  v_event uuid;
BEGIN
  IF pg_catalog.length(v_name) NOT BETWEEN 1 AND 100 OR p_verdict IS NULL OR p_verdict NOT IN ('approved', 'changes_requested', 'comment')
     OR (v_body IS NOT NULL AND pg_catalog.length(v_body) > 2000) OR v_body IS NULL OR p_file IS NULL THEN
    RAISE EXCEPTION 'invalid review feedback' USING ERRCODE = '22023';
  END IF;
  v_link := ludy_social.review_link_by_token(p_token, true);
  IF v_link.id IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_link.kind = 'plan' THEN
    RAISE EXCEPTION 'a plan link takes an answer per post' USING ERRCODE = '22023';
  END IF;
  PERFORM ludy_social.review_assert_post_open(v_link.org_id, v_link.post_id);
  PERFORM ludy_social.review_assert_pin_valid(v_link.org_id, v_link.post_id, p_file, p_pin_x, p_pin_y, p_pin_timestamp_ms);
  IF (SELECT pg_catalog.count(*) FROM ludy_social.review_feedback f WHERE f.org_id = v_link.org_id AND f.link_id = v_link.id) >= 100 THEN
    RAISE EXCEPTION 'review link answer limit reached' USING ERRCODE = '54000';
  END IF;
  INSERT INTO ludy_social.review_feedback (org_id, link_id, post_id, reviewer_name, verdict, body, changed, file_id, pin_x, pin_y, pin_timestamp_ms)
  VALUES (v_link.org_id, v_link.id, v_link.post_id, v_name, p_verdict, v_body,
          ludy_social.review_content_key(v_link.org_id, v_link.post_id) <> v_link.content_key,
          p_file, p_pin_x, p_pin_y, p_pin_timestamp_ms)
  RETURNING id INTO v_id;
  INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
  VALUES (v_link.org_id, 'social.review.answered', pg_catalog.jsonb_build_object('post_id', v_link.post_id, 'feedback_id', v_id), 'system')
  RETURNING id INTO v_event;
  INSERT INTO ludy_kernel.outbox_pending (org_id, event_id) VALUES (v_link.org_id, v_event);
  PERFORM pg_catalog.pg_notify('ludy_outbox', '');
  RETURN pg_catalog.jsonb_build_object('recorded', true);
END $$;
REVOKE ALL ON FUNCTION ludy_social.review_feedback_add_pinned(text, text, text, text, uuid, real, real, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_social.review_feedback_add_pinned(text, text, text, text, uuid, real, real, integer) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_social.review_plan_feedback_add_pinned(
  p_token text,
  p_post uuid,
  p_name text,
  p_verdict text,
  p_body text,
  p_file uuid,
  p_pin_x real,
  p_pin_y real,
  p_pin_timestamp_ms integer
) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link ludy_social.review_link;
  v_item ludy_social.review_link_post;
  v_name text := pg_catalog.btrim(coalesce(p_name, ''));
  v_body text := nullif(pg_catalog.btrim(coalesce(p_body, '')), '');
  v_id uuid;
  v_event uuid;
BEGIN
  IF pg_catalog.length(v_name) NOT BETWEEN 1 AND 100 OR p_verdict IS NULL OR p_verdict NOT IN ('approved', 'changes_requested', 'comment')
     OR (v_body IS NOT NULL AND pg_catalog.length(v_body) > 2000) OR v_body IS NULL OR p_file IS NULL THEN
    RAISE EXCEPTION 'invalid review feedback' USING ERRCODE = '22023';
  END IF;
  v_link := ludy_social.review_link_by_token(p_token, true);
  IF v_link.id IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_link.kind <> 'plan' OR p_post IS NULL THEN
    RAISE EXCEPTION 'not a post of this plan' USING ERRCODE = '22023';
  END IF;
  SELECT lp.* INTO v_item FROM ludy_social.review_link_post lp WHERE lp.org_id = v_link.org_id AND lp.link_id = v_link.id AND lp.post_id = p_post;
  IF v_item.id IS NULL THEN
    RAISE EXCEPTION 'not a post of this plan' USING ERRCODE = '22023';
  END IF;
  PERFORM ludy_social.review_assert_post_open(v_link.org_id, p_post);
  PERFORM ludy_social.review_assert_pin_valid(v_link.org_id, p_post, p_file, p_pin_x, p_pin_y, p_pin_timestamp_ms);
  IF (SELECT pg_catalog.count(*) FROM ludy_social.review_feedback f WHERE f.org_id = v_link.org_id AND f.link_id = v_link.id AND f.post_id = p_post) >= 20 THEN
    RAISE EXCEPTION 'review link answer limit reached' USING ERRCODE = '54000';
  END IF;
  INSERT INTO ludy_social.review_feedback (org_id, link_id, post_id, reviewer_name, verdict, body, changed, file_id, pin_x, pin_y, pin_timestamp_ms)
  VALUES (v_link.org_id, v_link.id, p_post, v_name, p_verdict, v_body,
          ludy_social.review_content_key(v_link.org_id, p_post) <> v_item.content_key,
          p_file, p_pin_x, p_pin_y, p_pin_timestamp_ms)
  RETURNING id INTO v_id;
  INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
  VALUES (v_link.org_id, 'social.review.answered', pg_catalog.jsonb_build_object('post_id', p_post, 'feedback_id', v_id), 'system')
  RETURNING id INTO v_event;
  INSERT INTO ludy_kernel.outbox_pending (org_id, event_id) VALUES (v_link.org_id, v_event);
  PERFORM pg_catalog.pg_notify('ludy_outbox', '');
  RETURN pg_catalog.jsonb_build_object('recorded', true);
END $$;
REVOKE ALL ON FUNCTION ludy_social.review_plan_feedback_add_pinned(text, uuid, text, text, text, uuid, real, real, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_social.review_plan_feedback_add_pinned(text, uuid, text, text, text, uuid, real, real, integer) TO ludy_app;
