-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#13217): allow exact uppercase system-generated employee codes (NV-<8 hex>)
-- inside ludy_hr.chat_summary_meta_ok(jsonb) so UUID hex containing CCCD (for example
-- NV-1ACCCD07) does not block probation or contract lifecycle reminders org-wide.
-- Free-text and lowercase variants remain rejected by the unchanged sensitive regex.
-- Forward-only, idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_hr.chat_summary_meta_ok(p_meta jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_key text;
  v_val jsonb;
  v_count integer := 0;
  v_str text;
  v_scan text;
BEGIN
  IF p_meta IS NULL OR pg_catalog.jsonb_typeof(p_meta) <> 'object' THEN
    RETURN false;
  END IF;
  IF pg_catalog.octet_length(p_meta::text) > 1024 THEN
    RETURN false;
  END IF;

  FOR v_key, v_val IN SELECT e.key, e.value FROM pg_catalog.jsonb_each(p_meta) AS e LOOP
    v_count := v_count + 1;
    IF v_count > 12 THEN
      RETURN false;
    END IF;
    IF v_key NOT IN ('event', 'title', 'period', 'count', 'status', 'kind', 'channel_label', 'employee_name', 'date') THEN
      RETURN false;
    END IF;
    IF v_key = 'count' THEN
      IF pg_catalog.jsonb_typeof(v_val) = 'null' THEN
        CONTINUE;
      END IF;
      IF pg_catalog.jsonb_typeof(v_val) <> 'number'
         OR v_val::text !~ '^[0-9]{1,5}$'
         OR (v_val::text)::integer NOT BETWEEN 0 AND 10000 THEN
        RETURN false;
      END IF;
    ELSE
      IF pg_catalog.jsonb_typeof(v_val) = 'null' THEN
        CONTINUE;
      END IF;
      IF pg_catalog.jsonb_typeof(v_val) <> 'string' THEN
        RETURN false;
      END IF;
      v_str := v_val #>> '{}';
      IF pg_catalog.char_length(v_str) > 200 THEN
        RETURN false;
      END IF;
      -- Strip exact uppercase system-generated employee codes (NV-<8 hex>) with a space
      -- before scanning so adjacent tokens never concatenate. Flag 'gc' keeps matching
      -- global and case-sensitive; \m and \M are zero-width word boundaries so adjacent
      -- codes like 'NV-1ACCCD07 NV-2BCCCD08' are both stripped while free-text, mixed-case
      -- and embedded forms stay rejected.
      v_scan := pg_catalog.regexp_replace(v_str, '\mNV-[0-9A-F]{8}\M', ' ', 'gc');
      IF v_scan ~* '(bot[0-9]{5,}:|hooks\.slack\.com/services/|luong|lương|salary|gross|net_?pay|thue|thuế|tncn|bhxh|bhyt|bhtn|bao hiem|bảo hiểm|cccd|cmnd|iban|so tai khoan|tai khoan|tài khoản|bank_?account|payslip\.pdf)' THEN
        RETURN false;
      END IF;
    END IF;
  END LOOP;

  RETURN true;
END $$;

REVOKE ALL ON FUNCTION
  ludy_hr.chat_summary_meta_ok(jsonb)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_hr.chat_summary_meta_ok(jsonb) FROM %I',
      v_role);
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_hr.chat_summary_meta_ok(jsonb)
TO ludy_tenant, ludy_app, ludy_worker;
