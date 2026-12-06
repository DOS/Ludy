-- SPDX-License-Identifier: AGPL-3.0-only
-- One fixed away auto-reply outside working hours (#6830, owner decision 2026-12-06):
-- - ludy_kernel.conversation_setting: away_reply_* org configuration, explicit owner/admin text approval,
--   working hours (Asia/Ho_Chi_Minh default, Mon-Fri 08:30-17:30), and allowed channels (facebook_page, zalo_oa only;
--   WhatsApp excluded at schema, contract, and runtime levels).
-- - ludy_kernel.conversation.away_reply_last_day: Vietnam calendar date of the last away auto-reply queued on the thread
--   (enforces at most once per conversation per Vietnam day).
-- - ludy_kernel.conversation_message.is_auto_reply: immutable flag marking an away auto-reply message so Dy's draft
--   discovery (conversation_draft_due) still drafts a real reply for the customer's unanswered inbound message.

ALTER TABLE ludy_kernel.conversation_setting
  ADD COLUMN IF NOT EXISTS away_reply_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS away_reply_text text,
  ADD COLUMN IF NOT EXISTS away_reply_approved_at timestamptz,
  ADD COLUMN IF NOT EXISTS away_reply_approved_by uuid,
  ADD COLUMN IF NOT EXISTS away_reply_timezone text NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
  ADD COLUMN IF NOT EXISTS away_reply_work_days smallint[] NOT NULL DEFAULT ARRAY[1, 2, 3, 4, 5]::smallint[],
  ADD COLUMN IF NOT EXISTS away_reply_start_minute smallint NOT NULL DEFAULT 510,
  ADD COLUMN IF NOT EXISTS away_reply_end_minute smallint NOT NULL DEFAULT 1050,
  ADD COLUMN IF NOT EXISTS away_reply_channels text[] NOT NULL DEFAULT ARRAY['facebook_page', 'zalo_oa']::text[];

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'conversation_setting_away_reply_text_ck'
      AND conrelid = 'ludy_kernel.conversation_setting'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.conversation_setting
      ADD CONSTRAINT conversation_setting_away_reply_text_ck
      CHECK (away_reply_text IS NULL OR (pg_catalog.btrim(away_reply_text) <> '' AND pg_catalog.char_length(away_reply_text) <= 1000));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'conversation_setting_away_reply_approved_ck'
      AND conrelid = 'ludy_kernel.conversation_setting'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.conversation_setting
      ADD CONSTRAINT conversation_setting_away_reply_approved_ck
      CHECK (away_reply_approved_at IS NULL OR (away_reply_text IS NOT NULL AND away_reply_approved_by IS NOT NULL));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'conversation_setting_away_reply_timezone_ck'
      AND conrelid = 'ludy_kernel.conversation_setting'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.conversation_setting
      ADD CONSTRAINT conversation_setting_away_reply_timezone_ck
      CHECK (pg_catalog.btrim(away_reply_timezone) <> '' AND pg_catalog.char_length(away_reply_timezone) <= 64);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'conversation_setting_away_reply_work_days_ck'
      AND conrelid = 'ludy_kernel.conversation_setting'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.conversation_setting
      ADD CONSTRAINT conversation_setting_away_reply_work_days_ck
      CHECK (away_reply_work_days <@ ARRAY[1, 2, 3, 4, 5, 6, 7]::smallint[]);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'conversation_setting_away_reply_hours_ck'
      AND conrelid = 'ludy_kernel.conversation_setting'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.conversation_setting
      ADD CONSTRAINT conversation_setting_away_reply_hours_ck
      CHECK (away_reply_start_minute BETWEEN 0 AND 1439 AND away_reply_end_minute BETWEEN 1 AND 1440 AND away_reply_end_minute > away_reply_start_minute);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'conversation_setting_away_reply_channels_ck'
      AND conrelid = 'ludy_kernel.conversation_setting'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.conversation_setting
      ADD CONSTRAINT conversation_setting_away_reply_channels_ck
      CHECK (away_reply_channels <@ ARRAY['facebook_page', 'zalo_oa']::text[]);
  END IF;
END $$;

GRANT UPDATE (
  away_reply_enabled,
  away_reply_text,
  away_reply_approved_at,
  away_reply_approved_by,
  away_reply_timezone,
  away_reply_work_days,
  away_reply_start_minute,
  away_reply_end_minute,
  away_reply_channels
) ON ludy_kernel.conversation_setting TO ludy_tenant;

ALTER TABLE ludy_kernel.conversation
  ADD COLUMN IF NOT EXISTS away_reply_last_day date;

GRANT UPDATE (away_reply_last_day) ON ludy_kernel.conversation TO ludy_tenant;

ALTER TABLE ludy_kernel.conversation_message
  ADD COLUMN IF NOT EXISTS is_auto_reply boolean NOT NULL DEFAULT false;

-- Update conversation_draft_due so an away auto-reply (is_auto_reply = true) does not hide an unanswered
-- customer message from Dy's automatic draft queue.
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
  JOIN ludy_kernel.channel_connection ch ON ch.org_id = c.org_id AND ch.id = c.channel_connection_id AND ch.status = 'active'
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
REVOKE ALL ON FUNCTION ludy_kernel.conversation_draft_due(integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_draft_due(integer) TO ludy_worker;
