-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#6407, Stage 10C / S10-3): Extend ludy_hr.employee_asset_handover into an
-- SME assigned assets handoff ledger with issue/return condition, warranty & return due dates,
-- employee self-service receipt acknowledgement on /hr/my, and onboarding submission linkage.
-- Zero new tables and zero org_purge changes; idempotent.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_hr.employee_asset_handover
  ADD COLUMN IF NOT EXISTS serial_number text NULL,
  ADD COLUMN IF NOT EXISTS condition_on_issue text NULL,
  ADD COLUMN IF NOT EXISTS condition_on_return text NULL,
  ADD COLUMN IF NOT EXISTS warranty_expires_on date NULL,
  ADD COLUMN IF NOT EXISTS return_due_on date NULL,
  ADD COLUMN IF NOT EXISTS acknowledged_by_employee_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS acknowledged_note text NULL,
  ADD COLUMN IF NOT EXISTS onboarding_submission_id uuid NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.employee_asset_handover'::pg_catalog.regclass
       AND conname = 'employee_asset_handover_cond_issue_ck'
  ) THEN
    ALTER TABLE ludy_hr.employee_asset_handover
      ADD CONSTRAINT employee_asset_handover_cond_issue_ck
      CHECK (condition_on_issue IS NULL OR pg_catalog.char_length(pg_catalog.btrim(condition_on_issue)) BETWEEN 1 AND 200);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.employee_asset_handover'::pg_catalog.regclass
       AND conname = 'employee_asset_handover_cond_return_ck'
  ) THEN
    ALTER TABLE ludy_hr.employee_asset_handover
      ADD CONSTRAINT employee_asset_handover_cond_return_ck
      CHECK (condition_on_return IS NULL OR pg_catalog.char_length(pg_catalog.btrim(condition_on_return)) BETWEEN 1 AND 200);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.employee_asset_handover'::pg_catalog.regclass
       AND conname = 'employee_asset_handover_ack_note_ck'
  ) THEN
    ALTER TABLE ludy_hr.employee_asset_handover
      ADD CONSTRAINT employee_asset_handover_ack_note_ck
      CHECK (acknowledged_note IS NULL OR pg_catalog.char_length(pg_catalog.btrim(acknowledged_note)) BETWEEN 1 AND 500);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.employee_asset_handover'::pg_catalog.regclass
       AND conname = 'employee_asset_handover_return_due_ck'
  ) THEN
    ALTER TABLE ludy_hr.employee_asset_handover
      ADD CONSTRAINT employee_asset_handover_return_due_ck
      CHECK (return_due_on IS NULL OR return_due_on >= handed_over_on);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.employee_asset_handover'::pg_catalog.regclass
       AND conname = 'employee_asset_handover_warranty_ck'
  ) THEN
    ALTER TABLE ludy_hr.employee_asset_handover
      ADD CONSTRAINT employee_asset_handover_warranty_ck
      CHECK (warranty_expires_on IS NULL OR warranty_expires_on >= '1900-01-01'::date);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.employee_asset_handover'::pg_catalog.regclass
       AND conname = 'employee_asset_handover_onboarding_fk'
  ) THEN
    ALTER TABLE ludy_hr.employee_asset_handover
      ADD CONSTRAINT employee_asset_handover_onboarding_fk
      FOREIGN KEY (org_id, onboarding_submission_id)
      REFERENCES ludy_hr.onboarding_submission (org_id, id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS employee_asset_handover_onboarding_fk_idx
  ON ludy_hr.employee_asset_handover (org_id, onboarding_submission_id)
  WHERE onboarding_submission_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS employee_asset_handover_ledger_idx
  ON ludy_hr.employee_asset_handover (org_id, legal_entity_id, status, return_due_on);

CREATE OR REPLACE FUNCTION ludy_hr.employee_asset_handover_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_is_admin boolean := false;
  v_is_self boolean := false;
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.asset_code IS DISTINCT FROM OLD.asset_code
     OR NEW.handed_over_on IS DISTINCT FROM OLD.handed_over_on
     OR NEW.condition_on_issue IS DISTINCT FROM OLD.condition_on_issue
     OR NEW.warranty_expires_on IS DISTINCT FROM OLD.warranty_expires_on
     OR NEW.return_due_on IS DISTINCT FROM OLD.return_due_on
     OR NEW.onboarding_submission_id IS DISTINCT FROM OLD.onboarding_submission_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_ASSET_IMMUTABLE_COLUMN' USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.asset_name IS NOT DISTINCT FROM OLD.asset_name
     AND NEW.serial_number IS NOT DISTINCT FROM OLD.serial_number
     AND NEW.returned_on IS NOT DISTINCT FROM OLD.returned_on
     AND NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.notes IS NOT DISTINCT FROM OLD.notes
     AND NEW.cleared_by IS NOT DISTINCT FROM OLD.cleared_by
     AND NEW.condition_on_return IS NOT DISTINCT FROM OLD.condition_on_return
     AND NEW.acknowledged_by_employee_at IS NOT DISTINCT FROM OLD.acknowledged_by_employee_at
     AND NEW.acknowledged_note IS NOT DISTINCT FROM OLD.acknowledged_note THEN
    RETURN NEW;
  END IF;

  IF v_actor = 'user' AND v_user IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
        FROM ludy_kernel.tenant_member tm
       WHERE tm.org_id = OLD.org_id
         AND tm.user_id = v_user
         AND tm.role IN ('owner', 'admin')
    ) INTO v_is_admin;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = NEW.org_id
       AND e.id = NEW.employee_id
       AND e.erased_at IS NOT NULL
  ) THEN
    IF (v_actor IS DISTINCT FROM 'user' OR v_is_admin)
       AND NEW.asset_name IS NOT DISTINCT FROM OLD.asset_name
       AND NEW.returned_on IS NOT DISTINCT FROM OLD.returned_on
       AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.cleared_by IS NOT DISTINCT FROM OLD.cleared_by
       AND NEW.condition_on_return IS NOT DISTINCT FROM OLD.condition_on_return
       AND NEW.acknowledged_by_employee_at IS NOT DISTINCT FROM OLD.acknowledged_by_employee_at
       AND NEW.serial_number IS NULL
       AND NEW.notes IS NULL
       AND NEW.acknowledged_note IS NULL
       AND (OLD.serial_number IS NOT NULL OR OLD.notes IS NOT NULL OR OLD.acknowledged_note IS NOT NULL) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_ASSET_ERASE_IMMUTABLE' USING ERRCODE = 'check_violation';
  END IF;

  -- Self-service employee receipt acknowledgement path (only acknowledgement columns may change).
  IF (NEW.acknowledged_by_employee_at IS DISTINCT FROM OLD.acknowledged_by_employee_at
      OR NEW.acknowledged_note IS DISTINCT FROM OLD.acknowledged_note)
     AND NEW.asset_name IS NOT DISTINCT FROM OLD.asset_name
     AND NEW.serial_number IS NOT DISTINCT FROM OLD.serial_number
     AND NEW.returned_on IS NOT DISTINCT FROM OLD.returned_on
     AND NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.notes IS NOT DISTINCT FROM OLD.notes
     AND NEW.cleared_by IS NOT DISTINCT FROM OLD.cleared_by
     AND NEW.condition_on_return IS NOT DISTINCT FROM OLD.condition_on_return THEN
    IF v_actor = 'user' THEN
      v_is_self := ludy_hr.is_self_employee(OLD.org_id, OLD.employee_id);
      IF NOT v_is_self THEN
        RAISE EXCEPTION 'HR_ASSET_SELF_ACK_ONLY' USING ERRCODE = '42501';
      END IF;
    END IF;
    IF OLD.status <> 'assigned'
       OR OLD.acknowledged_by_employee_at IS NOT NULL
       OR NEW.acknowledged_by_employee_at IS NULL THEN
      RAISE EXCEPTION 'HR_ASSET_INVALID_ACK' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF v_actor = 'user' AND NOT v_is_admin THEN
    RAISE EXCEPTION 'HR_ASSET_ADMIN_ONLY' USING ERRCODE = '42501';
  END IF;

  IF OLD.status <> 'assigned' THEN
    RAISE EXCEPTION 'HR_ASSET_ALREADY_CLEARED' USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.asset_name IS DISTINCT FROM OLD.asset_name
     OR NEW.serial_number IS DISTINCT FROM OLD.serial_number
     OR NEW.acknowledged_by_employee_at IS DISTINCT FROM OLD.acknowledged_by_employee_at
     OR NEW.acknowledged_note IS DISTINCT FROM OLD.acknowledged_note
     OR NEW.status NOT IN ('returned', 'lost_waived') THEN
    RAISE EXCEPTION 'HR_ASSET_INVALID_TRANSITION' USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.employee_asset_handover_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

REVOKE UPDATE ON TABLE ludy_hr.employee_asset_handover FROM ludy_tenant;
GRANT UPDATE (
  serial_number,
  returned_on,
  status,
  notes,
  cleared_by,
  condition_on_return,
  acknowledged_by_employee_at,
  acknowledged_note,
  updated_at
) ON TABLE ludy_hr.employee_asset_handover TO ludy_tenant;

DROP POLICY IF EXISTS hr_asset_write_update ON ludy_hr.employee_asset_handover;
CREATE POLICY hr_asset_write_update ON ludy_hr.employee_asset_handover AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (
      EXISTS (
        SELECT 1
          FROM ludy_kernel.tenant_member tm
         WHERE tm.org_id = employee_asset_handover.org_id
           AND tm.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND tm.role IN ('owner', 'admin')
      )
      OR (
        EXISTS (
          SELECT 1
            FROM ludy_kernel.tenant_member tm
           WHERE tm.org_id = employee_asset_handover.org_id
             AND tm.user_id = (SELECT ludy_kernel.ctx_user_id())
             AND tm.role = 'member'
        )
        AND ludy_hr.is_self_employee(org_id, employee_id)
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (
      EXISTS (
        SELECT 1
          FROM ludy_kernel.tenant_member tm
         WHERE tm.org_id = employee_asset_handover.org_id
           AND tm.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND tm.role IN ('owner', 'admin')
      )
      OR (
        EXISTS (
          SELECT 1
            FROM ludy_kernel.tenant_member tm
           WHERE tm.org_id = employee_asset_handover.org_id
             AND tm.user_id = (SELECT ludy_kernel.ctx_user_id())
             AND tm.role = 'member'
        )
        AND ludy_hr.is_self_employee(org_id, employee_id)
      )
    )
  );
