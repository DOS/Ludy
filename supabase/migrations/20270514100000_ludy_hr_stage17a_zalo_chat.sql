-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#7794, Stage 17A): Extend HR chat notification channels and employee opt-in links
-- to support Zalo OA (zalo_oa) alongside Telegram and Slack.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- 1. Extend ludy_hr.chat_channel.kind CHECK constraint to allow 'zalo_oa'
DO $$
DECLARE
  v_con name;
BEGIN
  FOR v_con IN
    SELECT c.conname
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_attribute a
      ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.conrelid = 'ludy_hr.chat_channel'::pg_catalog.regclass
      AND c.contype = 'c'
      AND pg_catalog.cardinality(c.conkey) = 1
      AND a.attname = 'kind'
      AND c.conname <> 'chat_channel_kind_check'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE ludy_hr.chat_channel DROP CONSTRAINT IF EXISTS %I', v_con);
  END LOOP;
END $$;

ALTER TABLE ludy_hr.chat_channel DROP CONSTRAINT IF EXISTS chat_channel_kind_check;
ALTER TABLE ludy_hr.chat_channel
  ADD CONSTRAINT chat_channel_kind_check CHECK (kind IN ('telegram', 'slack', 'zalo_oa'));

-- 2. Extend ludy_hr.member_chat_link.kind CHECK constraint to allow 'zalo_oa'
DO $$
DECLARE
  v_con name;
BEGIN
  FOR v_con IN
    SELECT c.conname
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_attribute a
      ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.conrelid = 'ludy_hr.member_chat_link'::pg_catalog.regclass
      AND c.contype = 'c'
      AND pg_catalog.cardinality(c.conkey) = 1
      AND a.attname = 'kind'
      AND c.conname <> 'member_chat_link_kind_check'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE ludy_hr.member_chat_link DROP CONSTRAINT IF EXISTS %I', v_con);
  END LOOP;
END $$;

ALTER TABLE ludy_hr.member_chat_link DROP CONSTRAINT IF EXISTS member_chat_link_kind_check;
ALTER TABLE ludy_hr.member_chat_link
  ADD CONSTRAINT member_chat_link_kind_check CHECK (kind IN ('telegram', 'zalo_oa'));

-- 3. Update chat_channel_select RLS policy so active linked employees can view enabled
--    Telegram and Zalo OA channels for self-service opt-in on /hr/my.
DROP POLICY IF EXISTS chat_channel_select ON ludy_hr.chat_channel;
CREATE POLICY chat_channel_select ON ludy_hr.chat_channel AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (
      EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member tm
        WHERE tm.org_id = chat_channel.org_id
          AND tm.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND tm.role IN ('owner', 'admin')
      )
      OR (
        chat_channel.kind IN ('telegram', 'zalo_oa')
        AND chat_channel.enabled = true
        AND EXISTS (
          SELECT 1 FROM ludy_kernel.tenant_member tm
          WHERE tm.org_id = chat_channel.org_id
            AND tm.user_id = (SELECT ludy_kernel.ctx_user_id())
            AND tm.role = 'member'
        )
        AND EXISTS (
          SELECT 1 FROM ludy_hr.payroll_employee e
          WHERE e.org_id = chat_channel.org_id
            AND e.user_id = (SELECT ludy_kernel.ctx_user_id())
            AND e.erased_at IS NULL
            AND e.status = 'active'
        )
      )
    )
  );
