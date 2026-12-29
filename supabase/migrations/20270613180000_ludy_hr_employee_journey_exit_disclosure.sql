-- SPDX-License-Identifier: AGPL-3.0-only
-- Follow-up from PR #13719 (Refs #13735, #13685): gate self-service exit journey reads
-- on ludy_hr.payroll_employee.ended_on IS NOT NULL so HR can pre-seed exit checklist items
-- before disclosing a departure without leaking those steps to the employee.
-- Owner/admin reads, is_sensitive = false, le_scope, mcp_sealed_closed, and
-- member_vy_sealed_closed remain unchanged.
SET LOCAL lock_timeout = '2s';

DROP POLICY IF EXISTS employee_journey_item_select ON ludy_hr.employee_journey_item;
CREATE POLICY employee_journey_item_select ON ludy_hr.employee_journey_item
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (
      EXISTS (
        SELECT 1
          FROM ludy_kernel.tenant_member tm
         WHERE tm.org_id = employee_journey_item.org_id
           AND tm.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND tm.role IN ('owner', 'admin')
      )
      OR (
        employee_journey_item.is_sensitive = false
        AND ludy_hr.is_self_employee(employee_journey_item.org_id, employee_journey_item.employee_id)
        AND (
          employee_journey_item.journey_kind <> 'exit'
          OR EXISTS (
            SELECT 1
              FROM ludy_hr.payroll_employee pe
             WHERE pe.org_id = employee_journey_item.org_id
               AND pe.id = employee_journey_item.employee_id
               AND pe.legal_entity_id = employee_journey_item.legal_entity_id
               AND pe.user_id = (SELECT ludy_kernel.ctx_user_id())
               AND pe.erased_at IS NULL
               AND pe.ended_on IS NOT NULL
          )
        )
      )
    )
  );
