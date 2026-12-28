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
      -- Normalize to NFC with deterministic Unicode-aware collation (pg_c_utf8) so NFD
      -- Vietnamese text matches TS and locale cannot weaken word boundaries. Strip exact
      -- uppercase system-generated employee codes (NV-<8 hex>) with a space before scanning
      -- so adjacent tokens never concatenate, and skip stripping if any combining mark is
      -- adjacent to an NV-<8 hex> code (fail-closed for non-composing combining marks).
      -- Flag 'gc' keeps matching global and case-sensitive; \m and \M are zero-width word
      -- boundaries so adjacent codes like 'NV-1ACCCD07 NV-2BCCCD08' are both stripped.
      v_scan := pg_catalog.normalize(v_str, 'NFC');
      IF (v_scan COLLATE pg_catalog."pg_c_utf8") !~ '([\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]NV-[0-9A-F]{8}|NV-[0-9A-F]{8}[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f])' THEN
        v_scan := pg_catalog.regexp_replace(v_scan COLLATE pg_catalog."pg_c_utf8", '\mNV-[0-9A-F]{8}\M', ' ', 'gc');
      END IF;
      IF (v_scan COLLATE pg_catalog."pg_c_utf8") ~* '(bot[0-9]{5,}:|hooks\.slack\.com/services/|luong|lương|salary|gross|net_?pay|thue|thuế|tncn|bhxh|bhyt|bhtn|bao hiem|bảo hiểm|cccd|cmnd|iban|so tai khoan|tai khoan|tài khoản|bank_?account|payslip\.pdf)' THEN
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
