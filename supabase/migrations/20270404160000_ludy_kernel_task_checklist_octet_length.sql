-- SPDX-License-Identifier: AGPL-3.0-only
-- Precheck step text byte length in ludy_kernel.task_checklist_valid(jsonb) before UTF-8 character counting (#5128, #5244).
-- Each UTF-8 code point occupies at most 4 bytes, so 1..300 characters always fits in 1..1200 bytes; rejecting >1200-byte strings
-- upfront via pg_catalog.octet_length() avoids scanning multi-kilobyte UTF-8 code points in pg_catalog.length() or btrim().
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.task_checklist_valid(p_steps jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  -- Exact 25 Unicode whitespace / line-terminator code points stripped by ECMAScript String.prototype.trim() / Zod .trim():
  -- U+0009..U+000D, U+0020, U+00A0, U+1680, U+2000..U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF.
  v_ws constant text := U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF';
  v_step jsonb;
  v_text text;
BEGIN
  IF p_steps IS NULL OR pg_catalog.jsonb_typeof(p_steps) IS DISTINCT FROM 'array' THEN
    RETURN false;
  END IF;
  IF pg_catalog.jsonb_array_length(p_steps) > 50 THEN
    RETURN false;
  END IF;
  FOR v_step IN SELECT value FROM pg_catalog.jsonb_array_elements(p_steps)
  LOOP
    IF pg_catalog.jsonb_typeof(v_step) IS DISTINCT FROM 'object' THEN
      RETURN false;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.jsonb_object_keys(v_step) AS k(key)
      WHERE k.key NOT IN ('text', 'done')
    ) THEN
      RETURN false;
    END IF;
    IF pg_catalog.jsonb_typeof(v_step -> 'text') IS DISTINCT FROM 'string'
       OR pg_catalog.jsonb_typeof(v_step -> 'done') IS DISTINCT FROM 'boolean' THEN
      RETURN false;
    END IF;
    v_text := v_step ->> 'text';
    IF pg_catalog.octet_length(v_text) NOT BETWEEN 1 AND 1200 THEN
      RETURN false;
    END IF;
    IF pg_catalog.length(v_text) NOT BETWEEN 1 AND 300 THEN
      RETURN false;
    END IF;
    IF pg_catalog.length(pg_catalog.btrim(v_text, v_ws)) = 0 THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.task_checklist_valid(jsonb) FROM PUBLIC, ludy_app, ludy_worker, ludy_definer_tenant, ludy_prober, ludy_reporter, ludy_auth_reader;
GRANT EXECUTE ON FUNCTION ludy_kernel.task_checklist_valid(jsonb) TO ludy_tenant;
