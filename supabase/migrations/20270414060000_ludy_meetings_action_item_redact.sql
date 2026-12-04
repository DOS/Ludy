-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings (issue #6071): the recorder's redaction reaches an ACCEPTED draft action item. Idempotent; applied files stay untouched.
--
-- The draft redaction (meetings.transcript.redact) scans and rewrites the draft rows of a meeting, but an action item that is already accepted (stage 'draft', status 'accepted', a task made from it) was left
-- out: the tenant role cannot lock or change it, because the action_item update and delete policies cover status 'suggested' only (20261203000000), and that is on purpose: an accepted item is not edited
-- (action_item.edit) and not deleted. Yet the follow-up mail drafted from the draft and the draft translations read EVERY draft item whatever its status, so a number left in an accepted item could still go out.
-- Two definers give the redaction the one thing it needs, and nothing the update policy keeps closed:
--   ludy_meetings.action_item_redact_lock(meeting, ids)               the row lock of accepted draft items (the lock order of the other draft rows), the ids and stamps back and no text: a definer of this
--                                                                      schema never returns meeting text (the rule of the definer return types), the command reads the text with its own SELECT, which the recorder may.
--   ludy_meetings.action_item_redact_write(meeting, ids, stamps, spans) takes no text at all: per item and field the (start, kind) spans the detector must report; under the row lock it refuses a stale stamp
--                                                                      (REDACTION_STALE) and any span the detector does not report at that start and kind (REDACTION_SPAN_MISMATCH), and replaces each span
--                                                                      with the fixed mark of its kind (the five marks of REDACTION_MARK_BY_KIND, pinned equal by a database test). It writes title, who_drafted, when_drafted and updated_at
--                                                                      of accepted draft items of the meeting, and nothing else: flags, status, task_id and the stage stay as they are.
-- Both: the recorder of the meeting only (user actor, the meeting's recorder from the sealed context), checked before the lock and AGAIN under the row lock, granted to the tenant role and the app login (as erase_drop_private_results
-- is); the invariant suite names them (org-app-public-definers, promoted from the pending entries of #6071).
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.action_item_redact_lock(p_meeting_id uuid, p_item_ids uuid[])
RETURNS TABLE(item_id uuid, item_updated_at timestamp with time zone)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_row record;
  v_ids uuid[] := ARRAY[]::uuid[];
  v_stamps timestamp with time zone[] := ARRAY[]::timestamp with time zone[];
BEGIN
  IF v_org IS NULL OR p_meeting_id IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR NOT ludy_meetings.is_meeting_recorder(v_org, p_meeting_id) THEN
    RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  FOR v_row IN
    SELECT i.id, i.updated_at
      FROM ludy_meetings.action_item i
     WHERE i.org_id = v_org AND i.meeting_id = p_meeting_id AND i.id = ANY (p_item_ids) AND i.stage = 'draft' AND i.status = 'accepted'
     ORDER BY i.id
       FOR NO KEY UPDATE
  LOOP
    v_ids := v_ids || v_row.id;
    v_stamps := v_stamps || v_row.updated_at;
  END LOOP;
  -- The recorder again, now that the rows are locked: whoever records the meeting at this point is who may redact it.
  IF NOT ludy_meetings.is_meeting_recorder(v_org, p_meeting_id) THEN
    RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT x.id, x.ts FROM ROWS FROM (pg_catalog.unnest(v_ids), pg_catalog.unnest(v_stamps)) AS x(id, ts) ORDER BY x.id;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.action_item_redact_lock(uuid, uuid[]) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.action_item_redact_lock(uuid, uuid[]) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.action_item_redact_lock(uuid, uuid[]) TO ludy_tenant, ludy_app;

CREATE OR REPLACE FUNCTION ludy_meetings.action_item_redact_write(p_meeting_id uuid, p_item_ids uuid[], p_stamps timestamp with time zone[], p_spans jsonb)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_fields constant text[] := ARRAY['title', 'who_drafted', 'when_drafted'];
  v_row record;
  v_sel jsonb;
  v_arr jsonb;
  v_text text[];
  v_starts integer[];
  v_kinds text[];
  v_marks text[];
  v_seen integer := 0;
  v_total integer := 0;
  -- The most items and the most spans one call may hold: REDACTION_SELECTIONS_MAX of the contract (a selection is one span of one item), the bound the command keeps; the definer keeps it too, whoever calls it.
  v_max constant integer := 500;
  v_k integer;
BEGIN
  IF v_org IS NULL OR p_meeting_id IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR NOT ludy_meetings.is_meeting_recorder(v_org, p_meeting_id) THEN
    RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  -- The shape of the call: the same number of ids and stamps, no id twice, and the spans an object of objects.
  IF p_item_ids IS NULL OR p_stamps IS NULL OR p_spans IS NULL OR pg_catalog.jsonb_typeof(p_spans) IS DISTINCT FROM 'object'
     OR pg_catalog.cardinality(p_item_ids) = 0 OR pg_catalog.cardinality(p_item_ids) > v_max OR pg_catalog.cardinality(p_item_ids) IS DISTINCT FROM pg_catalog.cardinality(p_stamps)
     OR pg_catalog.cardinality(p_item_ids) IS DISTINCT FROM (SELECT pg_catalog.count(DISTINCT x) FROM pg_catalog.unnest(p_item_ids) AS u(x))
     OR EXISTS (SELECT 1 FROM pg_catalog.unnest(p_item_ids) AS u(x) WHERE x IS NULL) THEN
    RAISE EXCEPTION 'REDACTION_SPAN_MISMATCH' USING ERRCODE = '22023';
  END IF;
  -- Every key of the spans is one of the given ids.
  IF EXISTS (SELECT 1 FROM pg_catalog.jsonb_object_keys(p_spans) AS k(key) WHERE k.key NOT IN (SELECT pg_catalog.unnest(p_item_ids)::text)) THEN
    RAISE EXCEPTION 'REDACTION_SPAN_MISMATCH' USING ERRCODE = '22023';
  END IF;
  -- The rows, locked in id order (the order of the lock function): accepted draft items of this meeting only; then the recorder again, under those locks.
  PERFORM 1 FROM ludy_meetings.action_item i
   WHERE i.org_id = v_org AND i.meeting_id = p_meeting_id AND i.id = ANY (p_item_ids) AND i.stage = 'draft' AND i.status = 'accepted'
   ORDER BY i.id
     FOR NO KEY UPDATE;
  IF NOT ludy_meetings.is_meeting_recorder(v_org, p_meeting_id) THEN
    RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  FOR v_row IN
    SELECT i.id, i.title, i.who_drafted, i.when_drafted, i.updated_at
      FROM ludy_meetings.action_item i
     WHERE i.org_id = v_org AND i.meeting_id = p_meeting_id AND i.id = ANY (p_item_ids) AND i.stage = 'draft' AND i.status = 'accepted'
     ORDER BY i.id
       FOR NO KEY UPDATE
  LOOP
    v_seen := v_seen + 1;
    -- The stamp the caller reviewed is the row's stamp now, else the text changed since.
    IF p_stamps[pg_catalog.array_position(p_item_ids, v_row.id)] IS DISTINCT FROM v_row.updated_at THEN
      RAISE EXCEPTION 'REDACTION_STALE';
    END IF;
    v_sel := p_spans -> v_row.id::text;
    IF v_sel IS NULL OR pg_catalog.jsonb_typeof(v_sel) IS DISTINCT FROM 'object' OR v_sel = '{}'::jsonb
       OR EXISTS (SELECT 1 FROM pg_catalog.jsonb_object_keys(v_sel) AS k(key) WHERE k.key <> ALL (v_fields)) THEN
      RAISE EXCEPTION 'REDACTION_SPAN_MISMATCH' USING ERRCODE = '22023';
    END IF;
    v_text := ARRAY[v_row.title, v_row.who_drafted, v_row.when_drafted];
    FOR v_k IN 1 .. 3 LOOP
      v_arr := v_sel -> v_fields[v_k];
      IF v_arr IS NULL THEN
        CONTINUE;
      END IF;
      -- A span is an object with a start (a positive integer) and a known kind and nothing else.
      IF pg_catalog.jsonb_typeof(v_arr) IS DISTINCT FROM 'array' OR pg_catalog.jsonb_array_length(v_arr) = 0
         OR EXISTS (
           SELECT 1 FROM pg_catalog.jsonb_array_elements(v_arr) AS e(v)
            WHERE pg_catalog.jsonb_typeof(e.v) IS DISTINCT FROM 'object'
               OR NOT COALESCE(pg_catalog.jsonb_typeof(e.v -> 'start') = 'number' AND (e.v ->> 'start') ~ '^[1-9][0-9]{0,8}$', false)
               OR NOT COALESCE((e.v ->> 'kind') IN ('email', 'phone', 'national_id', 'tax_code', 'bank_account') AND pg_catalog.jsonb_typeof(e.v -> 'kind') = 'string', false)
               OR EXISTS (SELECT 1 FROM pg_catalog.jsonb_object_keys(e.v) AS ok(key) WHERE ok.key NOT IN ('start', 'kind'))
         ) THEN
        RAISE EXCEPTION 'REDACTION_SPAN_MISMATCH' USING ERRCODE = '22023';
      END IF;
      -- The spans of the whole call, counted as they are met: more than the bound is refused (an exception rolls back what the loop wrote).
      v_total := v_total + pg_catalog.jsonb_array_length(v_arr);
      IF v_total > v_max THEN
        RAISE EXCEPTION 'REDACTION_SPAN_MISMATCH' USING ERRCODE = '22023';
      END IF;
      SELECT pg_catalog.array_agg((e.v ->> 'start')::integer ORDER BY e.o), pg_catalog.array_agg(e.v ->> 'kind' ORDER BY e.o)
        INTO v_starts, v_kinds
        FROM pg_catalog.jsonb_array_elements(v_arr) WITH ORDINALITY AS e(v, o);
      -- Every span is one the detector reports in the text as it is now, at that start and of that kind.
      IF EXISTS (
        SELECT 1 FROM ROWS FROM (pg_catalog.unnest(v_starts), pg_catalog.unnest(v_kinds)) AS s(st, kd)
         WHERE NOT EXISTS (SELECT 1 FROM ludy_kernel.text_detect(v_text[v_k]) d WHERE d.start_pos = s.st AND d.kind = s.kd)
      ) THEN
        RAISE EXCEPTION 'REDACTION_SPAN_MISMATCH' USING ERRCODE = '22023';
      END IF;
      -- The fixed marks of the five kinds (REDACTION_MARK_BY_KIND of the contract), as Unicode escapes so the file stays ASCII.
      SELECT pg_catalog.array_agg(
               CASE m.kd
                 WHEN 'email' THEN U&'[\0111\00e3 \1ea9n: email]'
                 WHEN 'phone' THEN U&'[\0111\00e3 \1ea9n: s\1ed1 \0111i\1ec7n tho\1ea1i]'
                 WHEN 'national_id' THEN U&'[\0111\00e3 \1ea9n: CCCD]'
                 WHEN 'tax_code' THEN U&'[\0111\00e3 \1ea9n: m\00e3 s\1ed1 thu\1ebf]'
                 WHEN 'bank_account' THEN U&'[\0111\00e3 \1ea9n: s\1ed1 t\00e0i kho\1ea3n]'
               END
               ORDER BY m.o)
        INTO v_marks
        FROM pg_catalog.unnest(v_kinds) WITH ORDINALITY AS m(kd, o);
      v_text[v_k] := ludy_kernel.text_redact_spans(v_text[v_k], v_starts, v_kinds, v_marks);
    END LOOP;
    UPDATE ludy_meetings.action_item i
       SET title = v_text[1], who_drafted = v_text[2], when_drafted = v_text[3], updated_at = pg_catalog.now()
     WHERE i.org_id = v_org AND i.meeting_id = p_meeting_id AND i.id = v_row.id;
  END LOOP;
  -- An id that is no accepted draft item of this meeting (a suggested or published item, another meeting's, none) is the same as a row that changed: the whole call is refused.
  IF v_seen IS DISTINCT FROM pg_catalog.cardinality(p_item_ids) THEN
    RAISE EXCEPTION 'REDACTION_STALE';
  END IF;
  RETURN v_seen;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.action_item_redact_write(uuid, uuid[], timestamp with time zone[], jsonb) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.action_item_redact_write(uuid, uuid[], timestamp with time zone[], jsonb) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.action_item_redact_write(uuid, uuid[], timestamp with time zone[], jsonb) TO ludy_tenant, ludy_app;
