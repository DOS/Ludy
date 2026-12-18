-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR + Messenger (#9728, Stage 37 S37-2):
--   1. Native 'ludy_messenger' HR notification channel on ludy_hr.chat_channel (zero external secrets).
--   2. Update worker-only ludy_hr.chat_delivery_context(uuid) to expose messenger_channel_id while
--      preserving REVOKE ALL / GRANT EXECUTE TO ludy_worker and search_path = pg_catalog, pg_temp.
--   3. Extend ludy_messenger.channel & ludy_messenger.message object_type CHECK with strictly
--      salary-free HR object types ('hr_opening', 'hr_shift_roster', 'hr_leave_request').
--   4. Add partial unique index message_system_idempotency_uq on ludy_messenger.message for
--      idempotent system posts.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. Extend ludy_hr.chat_channel for native Ludy Messenger delivery
-- ============================================================================
ALTER TABLE ludy_hr.chat_channel
  ADD COLUMN IF NOT EXISTS messenger_channel_id uuid NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = 'ludy_hr.chat_channel'::pg_catalog.regclass
      AND c.conname = 'chat_channel_messenger_fk'
  ) THEN
    -- migration-lint: cross-module FK references ludy_messenger.channel(org_id, id) for native HR channel delivery (#9728).
    ALTER TABLE ludy_hr.chat_channel
      ADD CONSTRAINT chat_channel_messenger_fk
      FOREIGN KEY (org_id, messenger_channel_id)
      REFERENCES ludy_messenger.channel (org_id, id) ON DELETE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS chat_channel_messenger_channel_idx
  ON ludy_hr.chat_channel (org_id, messenger_channel_id)
  WHERE messenger_channel_id IS NOT NULL;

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
  ADD CONSTRAINT chat_channel_kind_check
  CHECK (kind IN ('telegram', 'slack', 'zalo_oa', 'ludy_messenger'));

ALTER TABLE ludy_hr.chat_channel DROP CONSTRAINT IF EXISTS chat_channel_messenger_pair_ck;
ALTER TABLE ludy_hr.chat_channel
  ADD CONSTRAINT chat_channel_messenger_pair_ck
  CHECK ((kind = 'ludy_messenger') = (messenger_channel_id IS NOT NULL));

-- ============================================================================
-- 2. Update worker-only ludy_hr.chat_delivery_context(uuid) with messenger_channel_id
-- ============================================================================
-- ludy:contract adr=0046
DROP FUNCTION IF EXISTS ludy_hr.chat_delivery_context(uuid);

CREATE FUNCTION ludy_hr.chat_delivery_context(p_id uuid)
RETURNS TABLE (
  id uuid,
  channel_id uuid,
  channel_kind text,
  channel_enabled boolean,
  channel_standing boolean,
  recipient_user_id uuid,
  recipient_chat_id text,
  recipient_consented boolean,
  kind text,
  deep_link_path text,
  summary_meta jsonb,
  status text,
  attempts integer,
  messenger_channel_id uuid
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_hr.chat_system();
BEGIN
  RETURN QUERY
  SELECT
    d.id,
    d.channel_id,
    c.kind,
    c.enabled,
    (ludy_hr.chat_standing(d.org_id, d.channel_id)
     AND (
       c.kind <> 'ludy_messenger'
       OR EXISTS (
         SELECT 1
         FROM ludy_messenger.channel mc
         WHERE mc.org_id = d.org_id
           AND mc.id = c.messenger_channel_id
           AND (
             mc.kind = 'public'
             OR (
               mc.kind = 'private'
               AND EXISTS (
                 SELECT 1
                 FROM ludy_messenger.channel_member mcm
                 WHERE mcm.org_id = mc.org_id
                   AND mcm.channel_id = mc.id
                   AND mcm.user_id = c.saved_by
               )
             )
           )
       )
     )),
    d.recipient_user_id,
    l.external_chat_id,
    (l.id IS NOT NULL AND l.revoked_at IS NULL AND l.consent_given_at IS NOT NULL
     AND EXISTS (
       SELECT 1
       FROM ludy_kernel.tenant_member tm
       JOIN ludy_kernel.user_account ua ON ua.id = tm.user_id
       JOIN ludy_hr.payroll_employee pe
         ON pe.org_id = tm.org_id
        AND pe.user_id = tm.user_id
        AND pe.erased_at IS NULL
        AND pe.status = 'active'
       WHERE tm.org_id = d.org_id
         AND tm.user_id = d.recipient_user_id
         AND tm.role IN ('owner', 'admin', 'member')
         AND ua.disabled_at IS NULL
         AND (
           d.kind <> 'attendance_reminder'
           OR tm.role IN ('owner', 'admin')
           OR EXISTS (
             SELECT 1
             FROM ludy_kernel.role_assignment ra
             WHERE ra.org_id = tm.org_id
               AND ra.user_id = tm.user_id
               AND (ra.legal_entity_id IS NULL OR ra.legal_entity_id = pe.legal_entity_id)
           )
           OR NOT EXISTS (
             SELECT 1
             FROM ludy_kernel.role_assignment ra
             WHERE ra.org_id = tm.org_id
               AND ra.user_id = tm.user_id
           )
         )
     )),
    d.kind,
    d.deep_link_path,
    d.summary_meta,
    d.status,
    d.attempts,
    c.messenger_channel_id
  FROM ludy_hr.chat_delivery d
  JOIN ludy_hr.chat_channel c ON c.org_id = d.org_id AND c.id = d.channel_id
  LEFT JOIN LATERAL (
    SELECT mcl.id, mcl.external_chat_id, mcl.revoked_at, mcl.consent_given_at
    FROM ludy_hr.member_chat_link mcl
    WHERE mcl.org_id = d.org_id
      AND mcl.channel_id = d.channel_id
      AND mcl.user_id = d.recipient_user_id
      AND mcl.revoked_at IS NULL
    ORDER BY mcl.created_at DESC
    LIMIT 1
  ) l ON d.recipient_user_id IS NOT NULL
  WHERE d.org_id = v_org AND d.id = p_id;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.chat_delivery_context(uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.chat_delivery_context(uuid) FROM %I', v_role);
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION ludy_hr.chat_delivery_context(uuid) TO ludy_worker;

-- ============================================================================
-- 3. Extend ludy_messenger object_type CHECK with strictly salary-free HR objects
--    (explicitly excluding hr_payslip, hr_payroll_run, hr_salary, hr_contract)
-- ============================================================================
DO $$
DECLARE
  v_con name;
BEGIN
  FOR v_con IN
    SELECT c.conname
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_attribute a
      ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.conrelid = 'ludy_messenger.channel'::pg_catalog.regclass
      AND c.contype = 'c'
      AND pg_catalog.cardinality(c.conkey) = 1
      AND a.attname = 'object_type'
      AND c.conname <> 'channel_object_type_check'
  LOOP
    -- migration-lint: cross-module extends ludy_messenger.channel object_type CHECK with salary-free HR objects (#9728).
    EXECUTE pg_catalog.format('ALTER TABLE ludy_messenger.channel DROP CONSTRAINT IF EXISTS %I', v_con);
  END LOOP;
END $$;

-- migration-lint: cross-module drops old ludy_messenger.channel object_type CHECK before widening (#9728).
ALTER TABLE ludy_messenger.channel DROP CONSTRAINT IF EXISTS channel_object_type_check;
-- migration-lint: cross-module adds salary-free HR object types to ludy_messenger.channel (#9728).
ALTER TABLE ludy_messenger.channel
  ADD CONSTRAINT channel_object_type_check
  CHECK (
    object_type IS NULL
    OR object_type IN (
      'invoice',
      'deal',
      'contract',
      'task',
      'proposal',
      'voucher',
      'project',
      'hr_opening',
      'hr_shift_roster',
      'hr_leave_request'
    )
  );

-- migration-lint: cross-module drops existing private-only leave thread CHECK before recreating (#9728).
ALTER TABLE ludy_messenger.channel DROP CONSTRAINT IF EXISTS channel_hr_leave_private_ck;
-- migration-lint: cross-module enforces private-only channels for hr_leave_request on ludy_messenger.channel (#9728).
ALTER TABLE ludy_messenger.channel
  ADD CONSTRAINT channel_hr_leave_private_ck
  CHECK (object_type IS DISTINCT FROM 'hr_leave_request' OR kind = 'private');

DO $$
DECLARE
  v_con name;
BEGIN
  FOR v_con IN
    SELECT c.conname
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_attribute a
      ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.conrelid = 'ludy_messenger.message'::pg_catalog.regclass
      AND c.contype = 'c'
      AND pg_catalog.cardinality(c.conkey) = 1
      AND a.attname = 'object_type'
      AND c.conname <> 'message_object_type_check'
  LOOP
    -- migration-lint: cross-module extends ludy_messenger.message object_type CHECK with salary-free HR objects (#9728).
    EXECUTE pg_catalog.format('ALTER TABLE ludy_messenger.message DROP CONSTRAINT IF EXISTS %I', v_con);
  END LOOP;
END $$;

-- migration-lint: cross-module drops old ludy_messenger.message object_type CHECK before widening (#9728).
ALTER TABLE ludy_messenger.message DROP CONSTRAINT IF EXISTS message_object_type_check;
-- migration-lint: cross-module adds salary-free HR object types to ludy_messenger.message (#9728).
ALTER TABLE ludy_messenger.message
  ADD CONSTRAINT message_object_type_check
  CHECK (
    object_type IS NULL
    OR object_type IN (
      'invoice',
      'deal',
      'contract',
      'task',
      'proposal',
      'voucher',
      'project',
      'hr_opening',
      'hr_shift_roster',
      'hr_leave_request'
    )
  );

-- ============================================================================
-- 4. Partial unique index for idempotent system posts on ludy_messenger.message
-- ============================================================================
-- migration-lint: cross-module adds partial unique idempotency index for system messages on ludy_messenger.message (#9728).
CREATE UNIQUE INDEX IF NOT EXISTS message_system_idempotency_uq
  ON ludy_messenger.message (org_id, channel_id, client_idempotency_key)
  WHERE sender_kind = 'system' AND client_idempotency_key IS NOT NULL;
