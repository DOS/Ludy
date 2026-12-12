-- SPDX-License-Identifier: AGPL-3.0-only
-- PDPL erasure scrub for cached project comms idempotency responses (#8040, step 2).
-- Modelled on ludy_kernel.idempotency_scrub_personal_data_triage (20270404100000):
-- owner-only SECURITY DEFINER under ludy_app that scrubs PII across all 8
-- PII-returning projects.comms.* commands in ludy_kernel.idempotency_key.

SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.idempotency_scrub_personal_data_comms(
  p_channel_ids text[],
  p_next_channel_names text[],
  p_next_channel_descriptions text[],
  p_thread_ids text[],
  p_next_thread_titles text[],
  p_message_ids text[],
  p_next_message_bodies text[]
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_agent uuid := ludy_kernel.ctx_agent_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_n integer := 0;
  v_step integer := 0;
  v_has_channels boolean := p_channel_ids IS NOT NULL AND pg_catalog.cardinality(p_channel_ids) > 0;
  v_has_threads boolean := p_thread_ids IS NOT NULL AND pg_catalog.cardinality(p_thread_ids) > 0;
  v_has_messages boolean := p_message_ids IS NOT NULL AND pg_catalog.cardinality(p_message_ids) > 0;
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_agent IS NOT NULL OR v_user IS NULL OR NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = v_org
       AND m.user_id = v_user
       AND m.role = 'owner'
  ) THEN
    RAISE EXCEPTION 'IDEMPOTENCY_SCRUB_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF v_has_channels THEN
    IF p_next_channel_names IS NULL
       OR pg_catalog.cardinality(p_next_channel_names) <> pg_catalog.cardinality(p_channel_ids)
       OR p_next_channel_descriptions IS NULL
       OR pg_catalog.cardinality(p_next_channel_descriptions) <> pg_catalog.cardinality(p_channel_ids) THEN
      RAISE EXCEPTION 'IDEMPOTENCY_SCRUB_INVALID' USING ERRCODE = '22023';
    END IF;
  ELSIF coalesce(pg_catalog.cardinality(p_next_channel_names), 0) <> 0
        OR coalesce(pg_catalog.cardinality(p_next_channel_descriptions), 0) <> 0 THEN
    RAISE EXCEPTION 'IDEMPOTENCY_SCRUB_INVALID' USING ERRCODE = '22023';
  END IF;

  IF v_has_threads THEN
    IF p_next_thread_titles IS NULL
       OR pg_catalog.cardinality(p_next_thread_titles) <> pg_catalog.cardinality(p_thread_ids) THEN
      RAISE EXCEPTION 'IDEMPOTENCY_SCRUB_INVALID' USING ERRCODE = '22023';
    END IF;
  ELSIF coalesce(pg_catalog.cardinality(p_next_thread_titles), 0) <> 0 THEN
    RAISE EXCEPTION 'IDEMPOTENCY_SCRUB_INVALID' USING ERRCODE = '22023';
  END IF;

  IF v_has_messages THEN
    IF p_next_message_bodies IS NULL
       OR pg_catalog.cardinality(p_next_message_bodies) <> pg_catalog.cardinality(p_message_ids) THEN
      RAISE EXCEPTION 'IDEMPOTENCY_SCRUB_INVALID' USING ERRCODE = '22023';
    END IF;
  ELSIF coalesce(pg_catalog.cardinality(p_next_message_bodies), 0) <> 0 THEN
    RAISE EXCEPTION 'IDEMPOTENCY_SCRUB_INVALID' USING ERRCODE = '22023';
  END IF;

  IF NOT v_has_channels AND NOT v_has_threads AND NOT v_has_messages THEN
    RETURN 0;
  END IF;

  IF v_has_channels THEN
    UPDATE ludy_kernel.idempotency_key k
       SET response = pg_catalog.jsonb_set(
             pg_catalog.jsonb_set(
               k.response,
               '{value,channel,name}',
               coalesce(pg_catalog.to_jsonb(u.next_name), 'null'::jsonb),
               false
             ),
             '{value,channel,description}',
             coalesce(pg_catalog.to_jsonb(u.next_description), 'null'::jsonb),
             false
           )
      FROM ROWS FROM (
             pg_catalog.unnest(p_channel_ids),
             pg_catalog.unnest(p_next_channel_names),
             pg_catalog.unnest(p_next_channel_descriptions)
           ) AS u(channel_id, next_name, next_description)
     WHERE k.org_id = v_org
       AND k.command IN (
         'projects.comms.channel.create',
         'projects.comms.channel.update'
       )
       AND k.response IS NOT NULL
       AND k.response -> 'value' -> 'channel' ->> 'id' = u.channel_id;
    GET DIAGNOSTICS v_step = ROW_COUNT;
    v_n := v_n + v_step;

    UPDATE ludy_kernel.idempotency_key k
       SET response = pg_catalog.jsonb_set(
             k.response,
             '{value,thread,channelName}',
             coalesce(pg_catalog.to_jsonb(u.next_name), 'null'::jsonb),
             false
           )
      FROM ROWS FROM (
             pg_catalog.unnest(p_channel_ids),
             pg_catalog.unnest(p_next_channel_names)
           ) AS u(channel_id, next_name)
     WHERE k.org_id = v_org
       AND k.command IN (
         'projects.comms.thread.create',
         'projects.comms.thread.update',
         'projects.comms.message.create',
         'projects.comms.message.convert_to_task'
       )
       AND k.response IS NOT NULL
       AND k.response -> 'value' -> 'thread' ->> 'channelId' = u.channel_id;
    GET DIAGNOSTICS v_step = ROW_COUNT;
    v_n := v_n + v_step;
  END IF;

  IF v_has_threads THEN
    UPDATE ludy_kernel.idempotency_key k
       SET response = pg_catalog.jsonb_set(
             k.response,
             '{value,thread,title}',
             coalesce(pg_catalog.to_jsonb(u.next_title), 'null'::jsonb),
             false
           )
      FROM ROWS FROM (
             pg_catalog.unnest(p_thread_ids),
             pg_catalog.unnest(p_next_thread_titles)
           ) AS u(thread_id, next_title)
     WHERE k.org_id = v_org
       AND k.command IN (
         'projects.comms.thread.create',
         'projects.comms.thread.update',
         'projects.comms.message.create',
         'projects.comms.message.convert_to_task'
       )
       AND k.response IS NOT NULL
       AND k.response -> 'value' -> 'thread' ->> 'id' = u.thread_id;
    GET DIAGNOSTICS v_step = ROW_COUNT;
    v_n := v_n + v_step;
  END IF;

  IF v_has_messages THEN
    UPDATE ludy_kernel.idempotency_key k
       SET response = pg_catalog.jsonb_set(
             k.response,
             '{value,message,body}',
             coalesce(pg_catalog.to_jsonb(u.next_body), 'null'::jsonb),
             false
           )
      FROM ROWS FROM (
             pg_catalog.unnest(p_message_ids),
             pg_catalog.unnest(p_next_message_bodies)
           ) AS u(message_id, next_body)
     WHERE k.org_id = v_org
       AND k.command IN (
         'projects.comms.thread.create',
         'projects.comms.message.create',
         'projects.comms.message.update',
         'projects.comms.message.react',
         'projects.comms.message.convert_to_task'
       )
       AND k.response IS NOT NULL
       AND k.response -> 'value' -> 'message' ->> 'id' = u.message_id;
    GET DIAGNOSTICS v_step = ROW_COUNT;
    v_n := v_n + v_step;
  END IF;

  RETURN v_n;
END
$$;

REVOKE ALL ON FUNCTION ludy_kernel.idempotency_scrub_personal_data_comms(
  text[], text[], text[], text[], text[], text[], text[]
) FROM PUBLIC;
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
      'REVOKE ALL ON FUNCTION ludy_kernel.idempotency_scrub_personal_data_comms(text[], text[], text[], text[], text[], text[], text[]) FROM %I',
      v_role
    );
  END LOOP;
END
$$;
GRANT EXECUTE ON FUNCTION ludy_kernel.idempotency_scrub_personal_data_comms(
  text[], text[], text[], text[], text[], text[], text[]
) TO ludy_app;
