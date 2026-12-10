-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign Wave 5 Package N / Slice 31 (#7852, Refs #3318, #3319):
-- Automated & human-approved VietQR installment payment reminders (3-day pre-due and overdue).
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Add reminder state columns to ludy_sign.envelope_installment
-- ---------------------------------------------------------------------------

ALTER TABLE ludy_sign.envelope_installment
  ADD COLUMN IF NOT EXISTS auto_remind_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS pre_due_reminded_at timestamptz,
  ADD COLUMN IF NOT EXISTS overdue_reminded_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_reminded_at timestamptz,
  ADD COLUMN IF NOT EXISTS reminder_count integer NOT NULL DEFAULT 0 CHECK (reminder_count >= 0);

CREATE INDEX IF NOT EXISTS envelope_installment_auto_remind_due_idx
  ON ludy_sign.envelope_installment (org_id, due_date ASC)
  WHERE auto_remind_enabled = true AND status = 'pending' AND due_date IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. Worker due-org lookup for installment payment reminder sweep (ADR-0053 'work')
-- ---------------------------------------------------------------------------

-- migration-lint: cross-module reads ludy_kernel.tenant and ludy_kernel.org_app_on for installment reminder worker due-org lookup (#7852).
CREATE OR REPLACE FUNCTION ludy_sign.installment_remind_due_orgs(
  p_now timestamptz DEFAULT pg_catalog.now()
)
RETURNS TABLE(org_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := COALESCE(p_now, pg_catalog.now());
  v_today date := (v_now AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  v_pre_due_cutoff date := v_today + 3;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'SIGN_SWEEP_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT DISTINCT ei.org_id
  FROM ludy_sign.envelope_installment ei
  JOIN ludy_sign.envelope e
    ON e.org_id = ei.org_id
   AND e.id = ei.envelope_id
  JOIN ludy_kernel.tenant t
    ON t.org_id = ei.org_id
  WHERE t.status = 'active'
    AND ludy_kernel.org_app_on(ei.org_id, 'sign')
    AND e.status IN ('sent', 'in_progress', 'completed')
    AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
    AND ei.auto_remind_enabled = true
    AND ei.status = 'pending'
    AND ei.due_date IS NOT NULL
    AND (
      (ei.due_date >= v_today AND ei.due_date <= v_pre_due_cutoff AND ei.pre_due_reminded_at IS NULL)
      OR (ei.due_date < v_today AND ei.overdue_reminded_at IS NULL)
    )
    AND EXISTS (
      SELECT 1
      FROM ludy_sign.signer s
      WHERE s.org_id = e.org_id
        AND s.envelope_id = e.id
        AND s.signer_role <> 'cc'
        AND s.email IS NOT NULL
        AND pg_catalog.btrim(s.email) <> ''
    )
  ORDER BY ei.org_id ASC
  LIMIT 100;
END $$;

REVOKE ALL ON FUNCTION ludy_sign.installment_remind_due_orgs(timestamptz)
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
      'REVOKE ALL ON FUNCTION ludy_sign.installment_remind_due_orgs(timestamptz) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION ludy_sign.installment_remind_due_orgs(timestamptz) TO ludy_worker;
