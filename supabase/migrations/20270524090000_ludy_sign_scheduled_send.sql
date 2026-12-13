-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign Slice 81 (#8503): scheduled send ("send later"). A draft envelope can carry a future send
-- time, the member who scheduled it and the approval content hash at scheduling time. The worker
-- sweep reads due drafts through a worker-only SECURITY DEFINER lookup and sends each one through
-- the kernel command path, clearing the schedule in the same transaction as the send.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Schedule columns on the envelope
-- ---------------------------------------------------------------------------

ALTER TABLE ludy_sign.envelope
  ADD COLUMN IF NOT EXISTS scheduled_send_at timestamptz,
  ADD COLUMN IF NOT EXISTS scheduled_by uuid REFERENCES ludy_kernel.user_account (id),
  ADD COLUMN IF NOT EXISTS scheduled_content_hash text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_sign.envelope'::pg_catalog.regclass
      AND conname = 'envelope_scheduled_send_shape'
  ) THEN
    ALTER TABLE ludy_sign.envelope
      ADD CONSTRAINT envelope_scheduled_send_shape CHECK (
        (
          scheduled_send_at IS NULL
          AND scheduled_by IS NULL
          AND scheduled_content_hash IS NULL
        )
        OR (
          scheduled_send_at IS NOT NULL
          AND scheduled_by IS NOT NULL
          AND scheduled_content_hash IS NOT NULL
          AND pg_catalog.length(scheduled_content_hash) BETWEEN 16 AND 128
        )
      );
  END IF;
END $$;

-- Partial index: only scheduled drafts, a small set, so the due lookup stays cheap.
CREATE INDEX IF NOT EXISTS envelope_scheduled_send_due_idx
  ON ludy_sign.envelope (scheduled_send_at)
  WHERE scheduled_send_at IS NOT NULL AND status = 'draft';

-- ---------------------------------------------------------------------------
-- 2. Worker-only due lookup for the scheduled send sweep
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.scheduled_send_due(
  p_limit integer DEFAULT 50,
  p_now timestamptz DEFAULT NULL
)
RETURNS TABLE(org_id uuid, envelope_id uuid, scheduled_send_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200);
  v_now timestamptz := COALESCE(p_now, pg_catalog.now());
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'SIGN_SWEEP_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT e.org_id, e.id, e.scheduled_send_at
  FROM ludy_sign.envelope e
  JOIN ludy_kernel.tenant t ON t.org_id = e.org_id
  WHERE e.scheduled_send_at IS NOT NULL
    AND e.status = 'draft'
    AND e.scheduled_send_at <= v_now
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(e.org_id, 'sign')
  ORDER BY e.scheduled_send_at ASC, e.org_id ASC, e.id ASC
  LIMIT v_limit;
END $$;

REVOKE ALL ON FUNCTION
  ludy_sign.scheduled_send_due(integer, timestamptz)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION '
      || 'ludy_sign.scheduled_send_due(integer, timestamptz) '
      || 'FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_sign.scheduled_send_due(integer, timestamptz)
TO ludy_worker;
