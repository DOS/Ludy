-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 13 Slice 3 (#6621, Refs #6617; plan §2.3, ADR-0066 D-3): ID-only MCP agent wake hook for Projects Automation.
-- Adds fixed wake event type `projects.automation_wake` carrying strictly IDs, enum codes, and ISO timestamps
-- (`project_id`, optional `task_id`, `rule_id`, `trigger_event`, optional `priority`, optional `status`, `triggered_at`)
-- with zero task titles, descriptions, comments, emails, names, or custom field text.
-- Restates whole:
--   1. ludy_kernel.mcp_wake_body_ok(jsonb, uuid, uuid, uuid, text) from 20270209120000 (rebranded in 20270315090000)
--   2. ludy_kernel.agent_wake_delivery_line_body() from 20270209120000 (rebranded in 20270315090000)
--   3. ludy_kernel.mcp_wake_enqueue(uuid, uuid, text, jsonb, text[]) from 20270405200000

SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.mcp_wake_body_ok(p_body jsonb, p_id uuid, p_org uuid, p_grant uuid, p_type text)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  k text;
  v_item jsonb;
  v_items jsonb;
  v_fields jsonb;
  v_kind jsonb;
  v_val text;
  c_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
BEGIN
  IF p_body IS NULL OR pg_catalog.jsonb_typeof(p_body) <> 'object' THEN
    RETURN false;
  END IF;
  FOR k IN SELECT pg_catalog.jsonb_object_keys(p_body) LOOP
    IF k NOT IN ('id', 'type', 'created_at', 'org', 'grant', 'data') THEN
      RETURN false;
    END IF;
  END LOOP;
  IF p_body ->> 'id' IS DISTINCT FROM p_id::text OR p_body ->> 'org' IS DISTINCT FROM p_org::text OR p_body ->> 'grant' IS DISTINCT FROM p_grant::text
     OR p_body ->> 'type' IS DISTINCT FROM p_type THEN
    RETURN false;
  END IF;
  IF pg_catalog.jsonb_typeof(p_body -> 'created_at') IS DISTINCT FROM 'string' OR (p_body ->> 'created_at') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$' THEN
    RETURN false;
  END IF;
  IF pg_catalog.jsonb_typeof(p_body -> 'data') IS DISTINCT FROM 'object' THEN
    RETURN false;
  END IF;
  IF p_type = 'ping' THEN
    RETURN (p_body -> 'data') = '{}'::jsonb;
  ELSIF p_type = 'schedule.due' THEN
    FOR k IN SELECT pg_catalog.jsonb_object_keys(p_body -> 'data') LOOP
      IF k <> 'date' THEN
        RETURN false;
      END IF;
    END LOOP;
    RETURN COALESCE(pg_catalog.jsonb_typeof(p_body #> '{data,date}') = 'string' AND (p_body #>> '{data,date}') ~ '^\d{4}-\d{2}-\d{2}$', false);
  ELSIF p_type = 'signal.fired' THEN
    FOR k IN SELECT pg_catalog.jsonb_object_keys(p_body -> 'data') LOOP
      IF k <> 'items' THEN
        RETURN false;
      END IF;
    END LOOP;
    v_items := p_body #> '{data,items}';
    IF pg_catalog.jsonb_typeof(v_items) IS DISTINCT FROM 'array' OR pg_catalog.jsonb_array_length(v_items) NOT BETWEEN 1 AND 20 THEN
      RETURN false;
    END IF;
    FOR v_item IN SELECT * FROM pg_catalog.jsonb_array_elements(v_items) LOOP
      IF pg_catalog.jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
        RETURN false;
      END IF;
      FOR k IN SELECT pg_catalog.jsonb_object_keys(v_item) LOOP
        IF k NOT IN ('rule', 'key', 'severity', 'party_id', 'deal_id', 'invoice_id', 'amount', 'currency', 'due_on', 'days') THEN
          RETURN false;
        END IF;
      END LOOP;
      IF pg_catalog.jsonb_typeof(v_item -> 'rule') IS DISTINCT FROM 'string'
         OR (v_item ->> 'rule') NOT IN ('kernel.signals.deal_without_invoice', 'kernel.signals.receivable_with_open_deal', 'kernel.signals.supplier_bank_changed')
         OR pg_catalog.jsonb_typeof(v_item -> 'key') IS DISTINCT FROM 'string'
         OR (v_item ->> 'key') !~ '^[a-z]+(_[a-z]+)*(:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}){1,3}$'
         OR pg_catalog.jsonb_typeof(v_item -> 'severity') IS DISTINCT FROM 'string' OR (v_item ->> 'severity') NOT IN ('info', 'warn', 'block') THEN
        RETURN false;
      END IF;
      FOREACH k IN ARRAY ARRAY['party_id', 'deal_id', 'invoice_id'] LOOP
        IF v_item ? k AND (pg_catalog.jsonb_typeof(v_item -> k) IS DISTINCT FROM 'string' OR (v_item ->> k) !~ c_uuid) THEN
          RETURN false;
        END IF;
      END LOOP;
      IF v_item ? 'amount' AND (pg_catalog.jsonb_typeof(v_item -> 'amount') IS DISTINCT FROM 'string' OR (v_item ->> 'amount') !~ '^-?(0|[1-9][0-9]{0,17})(\.[0-9]{1,4})?$') THEN
        RETURN false;
      END IF;
      -- A currency names the unit of an amount and has no meaning without one.
      IF v_item ? 'currency' AND (NOT (v_item ? 'amount') OR pg_catalog.jsonb_typeof(v_item -> 'currency') IS DISTINCT FROM 'string' OR (v_item ->> 'currency') !~ '^[A-Z]{3}$') THEN
        RETURN false;
      END IF;
      IF v_item ? 'due_on' AND (pg_catalog.jsonb_typeof(v_item -> 'due_on') IS DISTINCT FROM 'string' OR (v_item ->> 'due_on') !~ '^\d{4}-\d{2}-\d{2}$') THEN
        RETURN false;
      END IF;
      IF v_item ? 'days' AND (pg_catalog.jsonb_typeof(v_item -> 'days') IS DISTINCT FROM 'number' OR (v_item ->> 'days') !~ '^[0-9]{1,4}$' OR (v_item ->> 'days')::integer > 3650) THEN
        RETURN false;
      END IF;
    END LOOP;
    RETURN true;
  ELSIF p_type = 'meetings.minutes_published' THEN
    FOR k IN SELECT pg_catalog.jsonb_object_keys(p_body -> 'data') LOOP
      IF k NOT IN ('meeting_id', 'published_at') THEN
        RETURN false;
      END IF;
    END LOOP;
    RETURN COALESCE(
      pg_catalog.jsonb_typeof(p_body #> '{data,meeting_id}') = 'string'
      AND (p_body #>> '{data,meeting_id}') ~ c_uuid
      AND pg_catalog.jsonb_typeof(p_body #> '{data,published_at}') = 'string'
      AND (p_body #>> '{data,published_at}') ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$',
      false
    );
  ELSIF p_type = 'projects.automation_wake' THEN
    -- ID-only MCP agent wake hook (#6621, ADR-0066 D-3): UUIDs, fixed enum codes, and ISO timestamp only.
    FOR k IN SELECT pg_catalog.jsonb_object_keys(p_body -> 'data') LOOP
      IF k NOT IN ('project_id', 'task_id', 'rule_id', 'trigger_event', 'priority', 'status', 'triggered_at') THEN
        RETURN false;
      END IF;
    END LOOP;
    IF pg_catalog.jsonb_typeof(p_body #> '{data,project_id}') IS DISTINCT FROM 'string'
       OR (p_body #>> '{data,project_id}') !~ c_uuid
       OR pg_catalog.jsonb_typeof(p_body #> '{data,rule_id}') IS DISTINCT FROM 'string'
       OR (p_body #>> '{data,rule_id}') !~ c_uuid
       OR pg_catalog.jsonb_typeof(p_body #> '{data,trigger_event}') IS DISTINCT FROM 'string'
       OR (p_body #>> '{data,trigger_event}') NOT IN (
         'task.created',
         'task.status_changed',
         'task.priority_changed',
         'task.subtasks_all_done',
         'github.pr_merged',
         'triage.received',
         'cycle.completed',
         'task.overdue'
       )
       OR pg_catalog.jsonb_typeof(p_body #> '{data,triggered_at}') IS DISTINCT FROM 'string'
       OR (p_body #>> '{data,triggered_at}') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$' THEN
      RETURN false;
    END IF;
    IF (p_body -> 'data') ? 'task_id'
       AND (pg_catalog.jsonb_typeof(p_body #> '{data,task_id}') IS DISTINCT FROM 'string' OR (p_body #>> '{data,task_id}') !~ c_uuid) THEN
      RETURN false;
    END IF;
    IF (p_body -> 'data') ? 'priority'
       AND (pg_catalog.jsonb_typeof(p_body #> '{data,priority}') IS DISTINCT FROM 'string' OR (p_body #>> '{data,priority}') NOT IN ('none', 'low', 'medium', 'high', 'urgent')) THEN
      RETURN false;
    END IF;
    IF (p_body -> 'data') ? 'status'
       AND (pg_catalog.jsonb_typeof(p_body #> '{data,status}') IS DISTINCT FROM 'string' OR (p_body #>> '{data,status}') NOT IN ('todo', 'in_progress', 'waiting', 'in_review', 'done', 'cancelled')) THEN
      RETURN false;
    END IF;
    RETURN true;
  END IF;
  SELECT t.fields INTO v_fields FROM ludy_kernel.mcp_wake_event_type t WHERE t.type = p_type;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  FOR k IN SELECT pg_catalog.jsonb_object_keys(p_body -> 'data') LOOP
    IF NOT (v_fields ? k) THEN
      RETURN false;
    END IF;
  END LOOP;
  FOR k IN SELECT pg_catalog.jsonb_object_keys(v_fields) LOOP
    v_kind := v_fields -> k;
    IF pg_catalog.jsonb_typeof(p_body #> ARRAY['data', k]) IS DISTINCT FROM 'string' THEN
      RETURN false;
    END IF;
    v_val := p_body #>> ARRAY['data', k];
    IF pg_catalog.jsonb_typeof(v_kind) = 'array' THEN
      IF NOT (v_kind @> pg_catalog.to_jsonb(v_val)) THEN
        RETURN false;
      END IF;
    ELSIF (v_kind #>> '{}') = 'id' THEN
      IF v_val !~ c_uuid THEN
        RETURN false;
      END IF;
    ELSIF (v_kind #>> '{}') = 'date' THEN
      IF v_val !~ '^\d{4}-\d{2}-\d{2}$' THEN
        RETURN false;
      END IF;
    ELSIF (v_kind #>> '{}') = 'amount' THEN
      IF v_val !~ '^-?(0|[1-9][0-9]{0,17})(\.[0-9]{1,4})?$' THEN
        RETURN false;
      END IF;
    ELSE
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.mcp_wake_body_ok(jsonb, uuid, uuid, uuid, text) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.mcp_wake_body_ok(jsonb, uuid, uuid, uuid, text) FROM %I', r.rolname);
  END LOOP;
END $$;

DO $$
BEGIN
  ALTER TABLE ludy_kernel.agent_wake_delivery DROP CONSTRAINT IF EXISTS agent_wake_delivery_type_check;
  ALTER TABLE ludy_kernel.agent_wake_delivery DROP CONSTRAINT IF EXISTS agent_wake_delivery_type_shape;
  ALTER TABLE ludy_kernel.agent_wake_delivery ADD CONSTRAINT agent_wake_delivery_type_shape
    CHECK (type IN ('signal.fired', 'schedule.due', 'ping', 'meetings.minutes_published', 'projects.automation_wake') OR type ~ '^(social|engage|ads)(\.[a-z_]+){1,3}$') NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
ALTER TABLE ludy_kernel.agent_wake_delivery VALIDATE CONSTRAINT agent_wake_delivery_type_shape;

DO $$
BEGIN
  ALTER TABLE ludy_kernel.agent_wake_delivery DROP CONSTRAINT IF EXISTS agent_wake_delivery_check;
  ALTER TABLE ludy_kernel.agent_wake_delivery DROP CONSTRAINT IF EXISTS agent_wake_delivery_body_fixed;
  ALTER TABLE ludy_kernel.agent_wake_delivery ADD CONSTRAINT agent_wake_delivery_body_fixed
    CHECK (type NOT IN ('signal.fired', 'schedule.due', 'ping', 'meetings.minutes_published', 'projects.automation_wake') OR ludy_kernel.mcp_wake_body_ok(body, id, org_id, grant_id, type) IS TRUE) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
ALTER TABLE ludy_kernel.agent_wake_delivery VALIDATE CONSTRAINT agent_wake_delivery_body_fixed;

CREATE OR REPLACE FUNCTION ludy_kernel.agent_wake_delivery_line_body() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.type NOT IN ('signal.fired', 'schedule.due', 'ping', 'meetings.minutes_published', 'projects.automation_wake') AND ludy_kernel.mcp_wake_body_ok(NEW.body, NEW.id, NEW.org_id, NEW.grant_id, NEW.type) IS NOT TRUE THEN
    RAISE EXCEPTION 'agent_wake_delivery: the body does not fit the registered type' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.agent_wake_delivery_line_body() FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.agent_wake_delivery_line_body() FROM %I', r.rolname);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION ludy_kernel.mcp_wake_enqueue(p_id uuid, p_grant_id uuid, p_type text, p_body jsonb, p_keys text[])
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_kernel.mcp_wake_system();
  v_user uuid;
  v_kind text;
  v_scopes text[];
  v_scope text;
  v_row ludy_kernel.agent_grant_wake%ROWTYPE;
  v_count integer;
  v_hour integer;
  v_same integer;
  v_meeting text;
  v_rule text;
  v_since timestamptz;
BEGIN
  SELECT g.user_id, g.kind, g.scopes INTO v_user, v_kind, v_scopes
  FROM ludy_kernel.agent_grant_wake w JOIN ludy_kernel.agent_grant g ON g.org_id = w.org_id AND g.id = w.grant_id
  WHERE w.org_id = v_org AND w.grant_id = p_grant_id AND w.enabled;
  IF NOT FOUND OR NOT ludy_kernel.mcp_grant_standing(p_grant_id, v_org, v_user) THEN
    RAISE EXCEPTION 'MCP_WAKE_GRANT' USING ERRCODE = '22023';
  END IF;
  IF p_type IN ('signal.fired', 'meetings.minutes_published', 'projects.automation_wake') AND v_kind = 'member' THEN
    RAISE EXCEPTION 'MCP_WAKE_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_type NOT IN ('signal.fired', 'schedule.due', 'ping', 'meetings.minutes_published', 'projects.automation_wake') THEN
    SELECT t.scope INTO v_scope FROM ludy_kernel.mcp_wake_event_type t WHERE t.type = p_type;
    IF NOT FOUND OR v_kind <> 'company' OR NOT (v_scope = ANY (v_scopes)) OR NOT ('ludy.read' = ANY (v_scopes)) THEN
      RAISE EXCEPTION 'MCP_WAKE_SCOPE' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF p_keys IS NOT NULL AND pg_catalog.cardinality(p_keys) > 20 THEN
    RAISE EXCEPTION 'MCP_WAKE_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_keys IS NOT NULL AND p_type IN ('schedule.due', 'ping', 'meetings.minutes_published', 'projects.automation_wake') THEN
    RAISE EXCEPTION 'MCP_WAKE_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_keys IS NOT NULL AND p_type NOT IN ('signal.fired', 'schedule.due', 'ping', 'meetings.minutes_published', 'projects.automation_wake')
     AND (pg_catalog.cardinality(p_keys) <> 1 OR p_keys[1] IS NULL
          OR p_keys[1] !~ ('^' || pg_catalog.replace(p_type, '.', '_') || '(:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}){1,3}:[0-9]{4}-[0-9]{2}-[0-9]{2}$')) THEN
    RAISE EXCEPTION 'MCP_WAKE_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_type = 'schedule.due' THEN
    SELECT w.* INTO v_row FROM ludy_kernel.agent_grant_wake w
    WHERE w.org_id = v_org AND w.grant_id = p_grant_id AND w.schedule <> 'off' AND w.next_due_at IS NOT NULL AND w.next_due_at <= pg_catalog.clock_timestamp()
    FOR UPDATE;
    IF NOT FOUND THEN
      RETURN false;
    END IF;
  END IF;
  IF p_keys IS NOT NULL AND p_type NOT IN ('signal.fired', 'schedule.due', 'ping', 'meetings.minutes_published', 'projects.automation_wake') THEN
    INSERT INTO ludy_kernel.agent_wake_signal_seen (org_id, grant_id, key) VALUES (v_org, p_grant_id, p_keys[1])
    ON CONFLICT (org_id, grant_id, key) DO NOTHING;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    IF v_count = 0 THEN
      RETURN false;
    END IF;
  END IF;
  IF p_type = 'meetings.minutes_published' THEN
    PERFORM 1 FROM ludy_kernel.agent_grant_wake w WHERE w.org_id = v_org AND w.grant_id = p_grant_id AND w.enabled FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'MCP_WAKE_GRANT' USING ERRCODE = '22023';
    END IF;
    v_since := pg_catalog.clock_timestamp() - interval '1 hour';
    v_meeting := p_body #>> '{data,meeting_id}';
    SELECT pg_catalog.count(*)::integer, (pg_catalog.count(*) FILTER (WHERE d.body #>> '{data,meeting_id}' IS NOT DISTINCT FROM v_meeting))::integer INTO v_hour, v_same
    FROM ludy_kernel.agent_wake_delivery d
    WHERE d.org_id = v_org AND d.grant_id = p_grant_id AND d.type = 'meetings.minutes_published' AND d.created_at > v_since;
    IF v_hour >= 60 OR (v_meeting IS NOT NULL AND v_same >= 3) THEN
      RETURN false;
    END IF;
  ELSIF p_type = 'projects.automation_wake' THEN
    PERFORM 1 FROM ludy_kernel.agent_grant_wake w WHERE w.org_id = v_org AND w.grant_id = p_grant_id AND w.enabled FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'MCP_WAKE_GRANT' USING ERRCODE = '22023';
    END IF;
    v_since := pg_catalog.clock_timestamp() - interval '1 hour';
    v_rule := p_body #>> '{data,rule_id}';
    SELECT pg_catalog.count(*)::integer, (pg_catalog.count(*) FILTER (WHERE d.body #>> '{data,rule_id}' IS NOT DISTINCT FROM v_rule))::integer INTO v_hour, v_same
    FROM ludy_kernel.agent_wake_delivery d
    WHERE d.org_id = v_org AND d.grant_id = p_grant_id AND d.type = 'projects.automation_wake' AND d.created_at > v_since;
    IF v_hour >= 60 OR (v_rule IS NOT NULL AND v_same >= 20) THEN
      RETURN false;
    END IF;
  END IF;
  INSERT INTO ludy_kernel.agent_wake_delivery (org_id, id, grant_id, type, body) VALUES (v_org, p_id, p_grant_id, p_type, p_body)
  ON CONFLICT (org_id, id) DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count = 0 THEN
    RETURN false;
  END IF;
  IF p_type = 'schedule.due' THEN
    UPDATE ludy_kernel.agent_grant_wake w SET
      next_due_at = ludy_kernel.mcp_wake_next_due(v_row.schedule, v_row.schedule_minute, v_row.schedule_weekday, pg_catalog.clock_timestamp()),
      updated_at = pg_catalog.clock_timestamp()
    WHERE w.org_id = v_org AND w.grant_id = p_grant_id;
  ELSIF p_keys IS NOT NULL AND p_type = 'signal.fired' THEN
    INSERT INTO ludy_kernel.agent_wake_signal_seen (org_id, grant_id, key) SELECT v_org, p_grant_id, k FROM pg_catalog.unnest(p_keys) AS k
    ON CONFLICT (org_id, grant_id, key) DO NOTHING;
  END IF;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.mcp_wake_enqueue(uuid, uuid, text, jsonb, text[]) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.mcp_wake_enqueue(uuid, uuid, text, jsonb, text[]) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.mcp_wake_enqueue(uuid, uuid, text, jsonb, text[]) TO ludy_worker;
