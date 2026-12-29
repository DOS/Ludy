-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 37-4 (#13754): worker-only, strictly non-PII SECURITY DEFINER snapshot for
-- Ludy Flows scheduled HR lifecycle triggers (hr.probation.ending_soon and hr.contract.expiring_soon).
-- ludy_hr.payroll_employee, ludy_hr.payroll_employment, and ludy_hr.probation_review enforce
-- RESTRICTIVE RLS requiring ctx_actor_type() = 'user', so SystemActor flow sweeps and dispatch
-- read ONLY non-PII IDs, legal_entity_id, dates, contract_type, term_months, fixed_term_sequence,
-- consecutive_fixed_term_count, latest_probation_decision, and art20_cap_reached
-- (zero names, zero salary, zero CCCD, zero BHXH, zero bank accounts).
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_hr.flow_lifecycle_candidates_snapshot(
  p_kind text,
  p_as_of_date date,
  p_legal_entity_id uuid DEFAULT NULL,
  p_horizon_days integer DEFAULT 60,
  p_limit integer DEFAULT 25,
  p_employee_id uuid DEFAULT NULL,
  p_exclude_run_keys text[] DEFAULT NULL,
  p_after_due_date date DEFAULT NULL,
  p_after_employee_id uuid DEFAULT NULL
)
RETURNS TABLE (
  employee_id uuid,
  employment_id uuid,
  legal_entity_id uuid,
  effective_from date,
  due_date date,
  days_left integer,
  contract_type text,
  term_months integer,
  fixed_term_sequence integer,
  consecutive_fixed_term_count integer,
  latest_probation_decision text,
  art20_cap_reached boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_hr.chat_system();
  v_status text;
  v_apps_off text[];
  v_horizon integer := LEAST(180, GREATEST(0, COALESCE(p_horizon_days, 60)));
  v_limit integer := LEAST(100, GREATEST(1, COALESCE(p_limit, 25)));
  v_rec record;
  v_hist record;
  v_consec integer;
  v_active_end date;
  v_active_seq integer;
  v_is_under_one_month boolean;
  v_row_end date;
  v_seq_adv boolean;
  v_started_after boolean;
  v_ext_beyond boolean;
BEGIN
  IF p_as_of_date IS NULL OR p_kind NOT IN ('probation', 'contract') THEN
    RETURN;
  END IF;

  SELECT t.status, t.apps_off
    INTO v_status, v_apps_off
    FROM ludy_kernel.tenant t
   WHERE t.org_id = v_org;

  IF NOT FOUND OR v_status IS DISTINCT FROM 'active' OR ('hr' = ANY (COALESCE(v_apps_off, ARRAY[]::text[]))) THEN
    RETURN;
  END IF;

  IF p_kind = 'probation' THEN
    RETURN QUERY
    WITH latest_emp AS (
      SELECT DISTINCT ON (pe.employee_id)
        pe.employee_id,
        pe.id AS employment_id,
        pe.legal_entity_id,
        pe.effective_from,
        pe.contract_type,
        pe.term_months,
        pe.fixed_term_sequence,
        pe.probation_end_on
      FROM ludy_hr.payroll_employment pe
      WHERE pe.org_id = v_org
        AND pe.effective_from <= p_as_of_date
        AND (p_employee_id IS NULL OR pe.employee_id = p_employee_id)
      ORDER BY pe.employee_id ASC, pe.effective_from DESC, pe.created_at DESC, pe.id DESC
    ),
    latest_rev AS (
      SELECT DISTINCT ON (pr.employee_id)
        pr.employee_id,
        pr.decision,
        pr.extended_until,
        pr.probation_end_on,
        pr.period_start,
        pr.period_end,
        pr.decided_at
      FROM ludy_hr.probation_review pr
      WHERE pr.org_id = v_org
        AND (p_employee_id IS NULL OR pr.employee_id = p_employee_id)
      ORDER BY pr.employee_id ASC, pr.decided_at DESC, pr.created_at DESC, pr.id DESC
    ),
    active_rev AS (
      SELECT
        lr.employee_id,
        lr.decision,
        lr.extended_until
      FROM latest_rev lr
      WHERE NOT EXISTS (
        SELECT 1
        FROM ludy_hr.payroll_employment pe2
        WHERE pe2.org_id = v_org
          AND pe2.employee_id = lr.employee_id
          AND pe2.effective_from <= p_as_of_date
          AND pe2.probation_end_on IS NULL
          AND (
            pe2.effective_from > COALESCE(lr.extended_until, lr.probation_end_on, lr.period_end)
            OR (lr.decided_at IS NOT NULL AND pe2.created_at > lr.decided_at AND pe2.effective_from > lr.period_start)
          )
      )
    ),
    eligible AS (
      SELECT
        e.id AS emp_id,
        le.employment_id AS term_id,
        e.legal_entity_id AS le_id,
        le.effective_from AS eff_from,
        CASE
          WHEN ar.decision = 'extend' AND ar.extended_until IS NOT NULL THEN ar.extended_until
          ELSE le.probation_end_on
        END AS target_due,
        le.contract_type AS c_type,
        le.term_months AS t_months,
        le.fixed_term_sequence AS f_seq,
        ar.decision AS rev_decision
      FROM ludy_hr.payroll_employee e
      JOIN latest_emp le
        ON le.employee_id = e.id
      LEFT JOIN active_rev ar
        ON ar.employee_id = e.id
      WHERE e.org_id = v_org
        AND e.status = 'active'
        AND e.erased_at IS NULL
        AND (p_legal_entity_id IS NULL OR e.legal_entity_id = p_legal_entity_id)
        AND (p_employee_id IS NULL OR e.id = p_employee_id)
        AND le.probation_end_on IS NOT NULL
        AND (ar.decision IS NULL OR ar.decision NOT IN ('pass', 'terminate'))
    ),
    filtered AS (
      SELECT
        el.*,
        (el.target_due - p_as_of_date)::integer AS d_left,
        CASE
          WHEN (el.target_due - p_as_of_date)::integer <= 0 THEN 'overdue'
          WHEN (el.target_due - p_as_of_date)::integer <= 7 THEN 'd7'
          WHEN (el.target_due - p_as_of_date)::integer <= 14 THEN 'd14'
          WHEN (el.target_due - p_as_of_date)::integer <= 30 THEN 'd30'
          ELSE 'd60'
        END AS bucket
      FROM eligible el
      WHERE (p_employee_id IS NOT NULL OR el.target_due <= (p_as_of_date + v_horizon))
        AND (
          p_after_due_date IS NULL
          OR el.target_due > p_after_due_date
          OR (el.target_due = p_after_due_date AND (p_after_employee_id IS NULL OR el.emp_id > p_after_employee_id))
        )
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_hr.payroll_employment fut
          WHERE fut.org_id = v_org
            AND fut.employee_id = el.emp_id
            AND fut.effective_from > p_as_of_date
            AND fut.probation_end_on IS NULL
            AND fut.effective_from > el.target_due
        )
    )
    SELECT
      f.emp_id,
      f.term_id,
      f.le_id,
      f.eff_from,
      f.target_due,
      f.d_left,
      f.c_type,
      f.t_months::integer,
      f.f_seq::integer,
      0::integer,
      f.rev_decision,
      false
    FROM filtered f
    WHERE p_exclude_run_keys IS NULL
       OR NOT (
         (
           pg_catalog.lower(pg_catalog.replace(f.emp_id::text, '-', ''))
           || ':' || pg_catalog.to_char(f.target_due, 'YYYYMMDD')
           || ':' || f.bucket
         ) = ANY (p_exclude_run_keys)
       )
    ORDER BY f.target_due ASC, f.emp_id ASC
    LIMIT v_limit;
    RETURN;
  END IF;

  -- p_kind = 'contract': fixed-term expiry with Art. 20(2) consecutive fixed-term count
  -- matching packages/l10n-vn/src/labor-contracts.ts analyzeContractRenewalHistory().
  FOR v_rec IN
    WITH latest_emp AS (
      SELECT DISTINCT ON (pe.employee_id)
        pe.employee_id,
        pe.id AS employment_id,
        pe.legal_entity_id,
        pe.effective_from,
        pe.contract_type,
        pe.term_months,
        pe.contract_end_on,
        pe.fixed_term_sequence
      FROM ludy_hr.payroll_employment pe
      WHERE pe.org_id = v_org
        AND pe.effective_from <= p_as_of_date
        AND (p_employee_id IS NULL OR pe.employee_id = p_employee_id)
      ORDER BY pe.employee_id ASC, pe.effective_from DESC, pe.created_at DESC, pe.id DESC
    ),
    latest_rev AS (
      SELECT DISTINCT ON (pr.employee_id)
        pr.employee_id,
        pr.decision,
        pr.extended_until,
        pr.probation_end_on,
        pr.period_start,
        pr.period_end,
        pr.decided_at
      FROM ludy_hr.probation_review pr
      WHERE pr.org_id = v_org
        AND (p_employee_id IS NULL OR pr.employee_id = p_employee_id)
      ORDER BY pr.employee_id ASC, pr.decided_at DESC, pr.created_at DESC, pr.id DESC
    ),
    active_rev AS (
      SELECT
        lr.employee_id,
        lr.decision
      FROM latest_rev lr
      WHERE NOT EXISTS (
        SELECT 1
        FROM ludy_hr.payroll_employment pe2
        WHERE pe2.org_id = v_org
          AND pe2.employee_id = lr.employee_id
          AND pe2.effective_from <= p_as_of_date
          AND pe2.probation_end_on IS NULL
          AND (
            pe2.effective_from > COALESCE(lr.extended_until, lr.probation_end_on, lr.period_end)
            OR (lr.decided_at IS NOT NULL AND pe2.created_at > lr.decided_at AND pe2.effective_from > lr.period_start)
          )
      )
    ),
    eligible AS (
      SELECT
        e.id AS emp_id,
        le.employment_id AS term_id,
        e.legal_entity_id AS le_id,
        le.effective_from AS eff_from,
        le.contract_type AS c_type,
        le.term_months AS t_months,
        COALESCE(
          le.contract_end_on,
          CASE
            WHEN le.term_months IS NOT NULL
              THEN (le.effective_from + pg_catalog.make_interval(months => le.term_months) - pg_catalog.make_interval(days => 1))::date
            ELSE NULL::date
          END
        ) AS target_due,
        le.fixed_term_sequence AS f_seq
      FROM ludy_hr.payroll_employee e
      JOIN latest_emp le
        ON le.employee_id = e.id
      LEFT JOIN active_rev ar
        ON ar.employee_id = e.id
      WHERE e.org_id = v_org
        AND e.status = 'active'
        AND e.erased_at IS NULL
        AND (p_legal_entity_id IS NULL OR e.legal_entity_id = p_legal_entity_id)
        AND (p_employee_id IS NULL OR e.id = p_employee_id)
        AND le.contract_type = 'fixed_term'
        AND (ar.decision IS NULL OR ar.decision <> 'terminate')
    ),
    filtered AS (
      SELECT
        el.*,
        (el.target_due - p_as_of_date)::integer AS d_left,
        CASE
          WHEN (el.target_due - p_as_of_date)::integer <= 0 THEN 'overdue'
          WHEN (el.target_due - p_as_of_date)::integer <= 7 THEN 'd7'
          WHEN (el.target_due - p_as_of_date)::integer <= 15 THEN 'd15'
          ELSE 'd30'
        END AS bucket
      FROM eligible el
      WHERE el.target_due IS NOT NULL
        AND (p_employee_id IS NOT NULL OR el.target_due <= (p_as_of_date + v_horizon))
        AND (
          p_after_due_date IS NULL
          OR el.target_due > p_after_due_date
          OR (el.target_due = p_after_due_date AND (p_after_employee_id IS NULL OR el.emp_id > p_after_employee_id))
        )
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_hr.payroll_employment fut
          WHERE fut.org_id = v_org
            AND fut.employee_id = el.emp_id
            AND fut.effective_from > p_as_of_date
            AND (
              fut.contract_type = 'indefinite'
              OR fut.effective_from > el.target_due
              OR COALESCE(
                fut.contract_end_on,
                CASE
                  WHEN fut.contract_type = 'fixed_term' AND fut.term_months IS NOT NULL
                    THEN (fut.effective_from + pg_catalog.make_interval(months => fut.term_months) - pg_catalog.make_interval(days => 1))::date
                  ELSE NULL::date
                END
              ) > el.target_due
            )
        )
    )
    SELECT f.*
    FROM filtered f
    WHERE p_exclude_run_keys IS NULL
       OR NOT (
         (
           pg_catalog.lower(pg_catalog.replace(f.emp_id::text, '-', ''))
           || ':' || pg_catalog.to_char(f.target_due, 'YYYYMMDD')
           || ':' || f.bucket
         ) = ANY (p_exclude_run_keys)
       )
    ORDER BY f.target_due ASC, f.emp_id ASC
    LIMIT v_limit
  LOOP
    v_consec := 0;
    v_active_end := NULL;
    v_active_seq := NULL;

    FOR v_hist IN
      SELECT
        pe.effective_from,
        pe.contract_type,
        pe.contract_form,
        pe.term_months,
        pe.contract_end_on,
        pe.fixed_term_sequence,
        pe.probation_end_on
      FROM ludy_hr.payroll_employment pe
      WHERE pe.org_id = v_org
        AND pe.employee_id = v_rec.emp_id
        AND pe.effective_from <= p_as_of_date
      ORDER BY pe.effective_from ASC, pe.created_at ASC, pe.id ASC
    LOOP
      IF v_hist.contract_type = 'indefinite' THEN
        v_consec := 0;
        v_active_end := NULL;
        v_active_seq := NULL;
        CONTINUE;
      END IF;

      v_is_under_one_month :=
        v_hist.contract_type = 'none'
        AND v_hist.probation_end_on IS NULL
        AND (v_hist.contract_end_on IS NOT NULL OR v_hist.contract_form IS NOT NULL);

      IF v_hist.contract_type <> 'fixed_term' AND NOT v_is_under_one_month THEN
        CONTINUE;
      END IF;

      v_row_end := COALESCE(
        v_hist.contract_end_on,
        CASE
          WHEN NOT v_is_under_one_month AND v_hist.term_months IS NOT NULL
            THEN (v_hist.effective_from + pg_catalog.make_interval(months => v_hist.term_months) - pg_catalog.make_interval(days => 1))::date
          ELSE NULL::date
        END
      );

      IF v_consec = 0 THEN
        IF NOT v_is_under_one_month AND v_hist.fixed_term_sequence IS NOT NULL AND v_hist.fixed_term_sequence >= 1 THEN
          v_consec := v_hist.fixed_term_sequence;
        ELSE
          v_consec := 1;
        END IF;
        v_active_seq := CASE WHEN v_is_under_one_month THEN NULL ELSE COALESCE(v_hist.fixed_term_sequence, v_consec) END;
        v_active_end := v_row_end;
        CONTINUE;
      END IF;

      v_seq_adv :=
        NOT v_is_under_one_month
        AND v_hist.fixed_term_sequence IS NOT NULL
        AND v_active_seq IS NOT NULL
        AND v_hist.fixed_term_sequence > v_active_seq;
      v_started_after := v_active_end IS NOT NULL AND v_hist.effective_from > v_active_end;
      v_ext_beyond :=
        v_row_end IS NOT NULL
        AND v_active_end IS NOT NULL
        AND v_row_end > v_active_end
        AND (v_hist.term_months IS NOT NULL OR v_hist.contract_end_on IS NOT NULL);

      IF v_seq_adv OR v_started_after OR v_ext_beyond THEN
        IF NOT v_is_under_one_month AND v_hist.fixed_term_sequence IS NOT NULL AND v_hist.fixed_term_sequence > v_consec THEN
          v_consec := v_hist.fixed_term_sequence;
        ELSE
          v_consec := v_consec + 1;
        END IF;
        v_active_seq := CASE WHEN v_is_under_one_month THEN NULL ELSE COALESCE(v_hist.fixed_term_sequence, v_consec) END;
        v_active_end := v_row_end;
      ELSIF v_active_end IS NULL AND v_row_end IS NOT NULL THEN
        v_active_end := v_row_end;
      END IF;
    END LOOP;

    employee_id := v_rec.emp_id;
    employment_id := v_rec.term_id;
    legal_entity_id := v_rec.le_id;
    effective_from := v_rec.eff_from;
    due_date := v_rec.target_due;
    days_left := v_rec.d_left;
    contract_type := v_rec.c_type;
    term_months := v_rec.t_months::integer;
    fixed_term_sequence := COALESCE(v_rec.f_seq::integer, CASE WHEN v_consec > 0 THEN v_consec ELSE 1 END);
    consecutive_fixed_term_count := v_consec;
    latest_probation_decision := NULL;
    art20_cap_reached := v_consec >= 2;
    RETURN NEXT;
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.flow_lifecycle_candidates_snapshot(text, date, uuid, integer, integer, uuid, text[], date, uuid)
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
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_hr.flow_lifecycle_candidates_snapshot(text, date, uuid, integer, integer, uuid, text[], date, uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION ludy_hr.flow_lifecycle_candidates_snapshot(text, date, uuid, integer, integer, uuid, text[], date, uuid)
  TO ludy_worker;
