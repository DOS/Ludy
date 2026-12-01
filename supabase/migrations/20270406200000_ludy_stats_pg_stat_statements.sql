-- SPDX-License-Identifier: AGPL-3.0-only
-- Isolate pg_stat_statements in its own schema and restrict its views and functions to pg_read_all_stats (#2181).
-- Idempotent across plain PostgreSQL 17 (superuser or non-superuser) and pre-installed Supabase databases.

CREATE SCHEMA IF NOT EXISTS ludy_stats;
REVOKE ALL ON SCHEMA ludy_stats FROM PUBLIC;
GRANT USAGE ON SCHEMA ludy_stats TO pg_read_all_stats;

DO $$
DECLARE
  v_ext_oid oid;
  v_ext_schema text;
  v_role record;
  v_rel record;
  v_fn record;
BEGIN
  -- Ensure no existing Ludy or Crove role holds explicit privileges on ludy_stats.
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
      AND NOT rolsuper
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON SCHEMA ludy_stats FROM %I', v_role.rolname);
  END LOOP;

  SELECT e.oid, n.nspname INTO v_ext_oid, v_ext_schema
  FROM pg_catalog.pg_extension e
  JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
  WHERE e.extname = 'pg_stat_statements';

  IF v_ext_oid IS NULL AND EXISTS (
    SELECT 1 FROM pg_catalog.pg_available_extensions WHERE name = 'pg_stat_statements'
  ) THEN
    BEGIN
      CREATE EXTENSION IF NOT EXISTS pg_stat_statements SCHEMA ludy_stats;
    EXCEPTION WHEN insufficient_privilege THEN
      -- pg_stat_statements is not trusted in upstream PostgreSQL; non-superuser runners cannot create it.
      NULL;
    END;
    SELECT e.oid, n.nspname INTO v_ext_oid, v_ext_schema
    FROM pg_catalog.pg_extension e
    JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname = 'pg_stat_statements';
  END IF;

  IF v_ext_oid IS NULL THEN
    RETURN;
  END IF;

  IF v_ext_schema <> 'ludy_stats' THEN
    BEGIN
      EXECUTE pg_catalog.format('GRANT USAGE ON SCHEMA %I TO pg_read_all_stats', v_ext_schema);
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;
  END IF;

  FOR v_rel IN
    SELECT n.nspname AS schema_name, c.relname AS rel_name
    FROM pg_catalog.pg_depend d
    JOIN pg_catalog.pg_class c ON c.oid = d.objid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE d.refclassid = 'pg_catalog.pg_extension'::pg_catalog.regclass
      AND d.refobjid = v_ext_oid
      AND d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass
      AND d.deptype = 'e'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON %I.%I FROM PUBLIC', v_rel.schema_name, v_rel.rel_name);
    FOR v_role IN
      SELECT rolname FROM pg_catalog.pg_roles
      WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%')
        AND rolname <> current_user
        AND NOT rolsuper
    LOOP
      EXECUTE pg_catalog.format('REVOKE ALL ON %I.%I FROM %I', v_rel.schema_name, v_rel.rel_name, v_role.rolname);
    END LOOP;
    EXECUTE pg_catalog.format('GRANT SELECT ON %I.%I TO pg_read_all_stats', v_rel.schema_name, v_rel.rel_name);
  END LOOP;

  FOR v_fn IN
    SELECT p.oid::pg_catalog.regprocedure::text AS sig, p.proname
    FROM pg_catalog.pg_depend d
    JOIN pg_catalog.pg_proc p ON p.oid = d.objid
    WHERE d.refclassid = 'pg_catalog.pg_extension'::pg_catalog.regclass
      AND d.refobjid = v_ext_oid
      AND d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass
      AND d.deptype = 'e'
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_fn.sig);
    FOR v_role IN
      SELECT rolname FROM pg_catalog.pg_roles
      WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%')
        AND rolname <> current_user
        AND NOT rolsuper
    LOOP
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM %I', v_fn.sig, v_role.rolname);
    END LOOP;
    IF v_fn.proname IN ('pg_stat_statements', 'pg_stat_statements_info') THEN
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO pg_read_all_stats', v_fn.sig);
    END IF;
  END LOOP;
END $$;
