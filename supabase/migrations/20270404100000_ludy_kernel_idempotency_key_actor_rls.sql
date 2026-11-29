-- SPDX-License-Identifier: AGPL-3.0-only
-- Actor-scoped RESTRICTIVE RLS on ludy_kernel.idempotency_key and narrow SECURITY DEFINER scrub helpers (#5245, #5127).
--
-- 1. ludy_kernel.idempotency_key holds cached command responses (`response` jsonb). Scoping SELECT/INSERT/UPDATE/DELETE
--    via an AS RESTRICTIVE policy ensures another user or agent in the same org cannot read or overwrite a peer actor's
--    cached response, while preserving same-actor command replay (user:<ctx_user_id>, agent:<ctx_agent_id>:<ctx_run_id>,
--    system:%) and leaving SECURITY DEFINER lifecycle procedures (org_purge, retention_purge, create_or_replay_org) intact.
-- 2. The three intentional cross-actor scrub callers (personalDataErase, scrubRoadmapSignalIdempotencyResponses,
--    supplierBankAccountErase) run through narrow SECURITY DEFINER helpers in ludy_kernel that check caller context,
--    membership role, and entity/state preconditions, and return only the scrubbed row count.
SET LOCAL lock_timeout = '2s';

DO $$
DECLARE
  n int := 0;
BEGIN
  LOOP
    BEGIN
      SET LOCAL lock_timeout = '2s';
      DROP POLICY IF EXISTS idempotency_key_actor_scope ON ludy_kernel.idempotency_key;
      CREATE POLICY idempotency_key_actor_scope ON ludy_kernel.idempotency_key
        AS RESTRICTIVE FOR ALL TO ludy_tenant
        USING (
          CASE (SELECT ludy_kernel.ctx_actor_type())
            WHEN 'user' THEN actor_key = ('user:' || ((SELECT ludy_kernel.ctx_user_id()))::text)
            WHEN 'agent' THEN actor_key = ('agent:' || ((SELECT ludy_kernel.ctx_agent_id()))::text || ':' || ((SELECT ludy_kernel.ctx_run_id()))::text)
            WHEN 'system' THEN pg_catalog.starts_with(actor_key, 'system:')
            ELSE false
          END
        )
        WITH CHECK (
          CASE (SELECT ludy_kernel.ctx_actor_type())
            WHEN 'user' THEN actor_key = ('user:' || ((SELECT ludy_kernel.ctx_user_id()))::text)
            WHEN 'agent' THEN actor_key = ('agent:' || ((SELECT ludy_kernel.ctx_agent_id()))::text || ':' || ((SELECT ludy_kernel.ctx_run_id()))::text)
            WHEN 'system' THEN pg_catalog.starts_with(actor_key, 'system:')
            ELSE false
          END
        );
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      n := n + 1;
      IF n >= 15 THEN
        RAISE;
      END IF;
      PERFORM pg_catalog.pg_sleep(1 + pg_catalog.random());
    END;
  END LOOP;
END $$;

-- migration-lint: cross-module verifies deleted ludy_projects.roadmap_signal rows before scrubbing cached idempotency responses
CREATE OR REPLACE FUNCTION ludy_kernel.idempotency_scrub_deleted_roadmap_signals(p_signal_ids text[])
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
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_agent IS NOT NULL OR v_user IS NULL OR NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = v_org
       AND m.user_id = v_user
       AND m.role IN ('owner', 'admin', 'member')
  ) THEN
    RAISE EXCEPTION 'IDEMPOTENCY_SCRUB_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_signal_ids IS NULL OR pg_catalog.cardinality(p_signal_ids) = 0 THEN
    RETURN 0;
  END IF;

  UPDATE ludy_kernel.idempotency_key k
     SET response = pg_catalog.jsonb_set(
           pg_catalog.jsonb_set(k.response, '{value,signal,accountLabel}', 'null'::jsonb, false),
           '{value,signal,quoteExcerpt}',
           'null'::jsonb,
           false
         )
   WHERE k.org_id = v_org
     AND k.command = 'projects.roadmap.signal.create'
     AND k.response IS NOT NULL
     AND k.response -> 'value' -> 'signal' ->> 'id' = ANY(p_signal_ids)
     AND NOT EXISTS (
       SELECT 1
         FROM ludy_projects.roadmap_signal s
        WHERE s.org_id = v_org
          AND s.id::text = (k.response -> 'value' -> 'signal' ->> 'id')
     );
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END
$$;

CREATE OR REPLACE FUNCTION ludy_kernel.idempotency_scrub_personal_data_roadmap_signals(
  p_signal_ids text[],
  p_next_account_labels text[],
  p_next_quote_excerpts text[],
  p_scrub_quote boolean DEFAULT true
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
  IF p_signal_ids IS NULL OR pg_catalog.cardinality(p_signal_ids) = 0 THEN
    RETURN 0;
  END IF;
  IF p_next_account_labels IS NULL
     OR pg_catalog.cardinality(p_next_account_labels) <> pg_catalog.cardinality(p_signal_ids)
     OR (p_scrub_quote AND (p_next_quote_excerpts IS NULL OR pg_catalog.cardinality(p_next_quote_excerpts) <> pg_catalog.cardinality(p_signal_ids))) THEN
    RAISE EXCEPTION 'IDEMPOTENCY_SCRUB_INVALID' USING ERRCODE = '22023';
  END IF;

  IF p_scrub_quote THEN
    UPDATE ludy_kernel.idempotency_key k
       SET response = pg_catalog.jsonb_set(
             pg_catalog.jsonb_set(
               k.response,
               '{value,signal,accountLabel}',
               coalesce(pg_catalog.to_jsonb(u.next_account_label), 'null'::jsonb),
               false
             ),
             '{value,signal,quoteExcerpt}',
             CASE
               WHEN k.response -> 'value' -> 'signal' ->> 'sourceType' = 'meetings.meeting'
                 THEN 'null'::jsonb
               ELSE coalesce(pg_catalog.to_jsonb(u.next_quote_excerpt), 'null'::jsonb)
             END,
             false
           )
      FROM ROWS FROM (
             pg_catalog.unnest(p_signal_ids),
             pg_catalog.unnest(p_next_account_labels),
             pg_catalog.unnest(p_next_quote_excerpts)
           ) AS u(signal_id, next_account_label, next_quote_excerpt)
     WHERE k.org_id = v_org
       AND k.command = 'projects.roadmap.signal.create'
       AND k.response IS NOT NULL
       AND k.response -> 'value' -> 'signal' ->> 'id' = u.signal_id;
  ELSE
    UPDATE ludy_kernel.idempotency_key k
       SET response = pg_catalog.jsonb_set(
             k.response,
             '{value,signal,accountLabel}',
             coalesce(pg_catalog.to_jsonb(u.next_account_label), 'null'::jsonb),
             false
           )
      FROM ROWS FROM (
             pg_catalog.unnest(p_signal_ids),
             pg_catalog.unnest(p_next_account_labels)
           ) AS u(signal_id, next_account_label)
     WHERE k.org_id = v_org
       AND k.command = 'projects.roadmap.signal.create'
       AND k.response IS NOT NULL
       AND k.response -> 'value' -> 'signal' ->> 'id' = u.signal_id;
  END IF;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END
$$;

CREATE OR REPLACE FUNCTION ludy_kernel.idempotency_scrub_personal_data_triage(
  p_triage_ids text[],
  p_next_titles text[],
  p_next_descriptions text[],
  p_next_declines text[]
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
  IF p_triage_ids IS NULL OR pg_catalog.cardinality(p_triage_ids) = 0 THEN
    RETURN 0;
  END IF;
  IF p_next_titles IS NULL OR pg_catalog.cardinality(p_next_titles) <> pg_catalog.cardinality(p_triage_ids)
     OR p_next_descriptions IS NULL OR pg_catalog.cardinality(p_next_descriptions) <> pg_catalog.cardinality(p_triage_ids)
     OR p_next_declines IS NULL OR pg_catalog.cardinality(p_next_declines) <> pg_catalog.cardinality(p_triage_ids) THEN
    RAISE EXCEPTION 'IDEMPOTENCY_SCRUB_INVALID' USING ERRCODE = '22023';
  END IF;

  UPDATE ludy_kernel.idempotency_key k
     SET response = pg_catalog.jsonb_set(
           pg_catalog.jsonb_set(
             pg_catalog.jsonb_set(
               k.response,
               '{value,item,title}',
               pg_catalog.to_jsonb(u.next_title),
               false
             ),
             '{value,item,description}',
             coalesce(pg_catalog.to_jsonb(u.next_description), 'null'::jsonb),
             false
           ),
           '{value,item,declineReason}',
           coalesce(pg_catalog.to_jsonb(u.next_decline_reason), 'null'::jsonb),
           false
         )
    FROM ROWS FROM (
           pg_catalog.unnest(p_triage_ids),
           pg_catalog.unnest(p_next_titles),
           pg_catalog.unnest(p_next_descriptions),
           pg_catalog.unnest(p_next_declines)
         ) AS u(triage_id, next_title, next_description, next_decline_reason)
   WHERE k.org_id = v_org
     AND k.command IN (
       'projects.triage.create',
       'projects.triage.accept',
       'projects.triage.merge',
       'projects.triage.snooze',
       'projects.triage.decline',
       'projects.triage.reopen'
     )
     AND k.response IS NOT NULL
     AND k.response -> 'value' -> 'item' ->> 'id' = u.triage_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END
$$;

-- migration-lint: cross-module verifies supplier bank accounts are retired and joins supplier_payment proposals during erasure scrub
CREATE OR REPLACE FUNCTION ludy_kernel.idempotency_scrub_supplier_bank_last4(p_party_id uuid)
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
  v_party text;
  v_n integer := 0;
BEGIN
  IF p_party_id IS NULL THEN
    RAISE EXCEPTION 'IDEMPOTENCY_SCRUB_INVALID' USING ERRCODE = '22023';
  END IF;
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
  IF EXISTS (
    SELECT 1
      FROM ludy_finance.supplier_bank_account a
     WHERE a.org_id = v_org
       AND a.party_id = p_party_id
       AND a.status = 'active'
  ) THEN
    RAISE EXCEPTION 'IDEMPOTENCY_SCRUB_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  v_party := pg_catalog.lower(p_party_id::text);
  WITH direct AS (
    UPDATE ludy_kernel.idempotency_key k
       SET response = pg_catalog.jsonb_set(k.response, '{value,last4}', pg_catalog.to_jsonb('****'::text), false)
     WHERE k.org_id = v_org
       AND pg_catalog.jsonb_typeof(k.response) = 'object'
       AND pg_catalog.jsonb_typeof(k.response -> 'value') = 'object'
       AND k.response -> 'value' ? 'last4'
       AND k.response -> 'value' ->> 'last4' IS DISTINCT FROM '****'
       AND pg_catalog.lower(k.response -> 'value' ->> 'partyId') = v_party
       AND (
         k.command IN (
           'finance.supplier_bank_account.add',
           'finance.supplier_bank_account.replace',
           'finance.supplier_bank_account.retire',
           'finance.supplier_payment.confirm_account',
           'finance.supplier_payment.cancel',
           'finance.supplier_payment.record'
         )
         OR (
           k.command = 'kernel.proposal.approve'
           AND EXISTS (
             SELECT 1
               FROM ludy_finance.supplier_payment p
              WHERE p.org_id = k.org_id
                AND p.party_id = p_party_id
                AND p.id::text = pg_catalog.lower(k.response -> 'value' ->> 'id')
           )
         )
       )
     RETURNING 1
  ), prepared AS (
    UPDATE ludy_kernel.idempotency_key k
       SET response = pg_catalog.jsonb_set(k.response, '{value,payload,last4}', pg_catalog.to_jsonb('****'::text), false)
     WHERE k.org_id = v_org
       AND k.command = 'finance.supplier_payment.prepare'
       AND pg_catalog.jsonb_typeof(k.response) = 'object'
       AND pg_catalog.jsonb_typeof(k.response -> 'value') = 'object'
       AND pg_catalog.jsonb_typeof(k.response -> 'value' -> 'payload') = 'object'
       AND k.response -> 'value' -> 'payload' ? 'last4'
       AND k.response -> 'value' -> 'payload' ->> 'last4' IS DISTINCT FROM '****'
       AND pg_catalog.lower(k.response -> 'value' -> 'payload' ->> 'partyId') = v_party
     RETURNING 1
  )
  SELECT ((SELECT pg_catalog.count(*)::int FROM direct) + (SELECT pg_catalog.count(*)::int FROM prepared)) INTO v_n;
  RETURN v_n;
END
$$;

REVOKE ALL ON FUNCTION ludy_kernel.idempotency_scrub_deleted_roadmap_signals(text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION ludy_kernel.idempotency_scrub_personal_data_roadmap_signals(text[], text[], text[], boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION ludy_kernel.idempotency_scrub_personal_data_triage(text[], text[], text[], text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION ludy_kernel.idempotency_scrub_supplier_bank_last4(uuid) FROM PUBLIC;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.idempotency_scrub_deleted_roadmap_signals(text[]) FROM %I', v_role);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.idempotency_scrub_personal_data_roadmap_signals(text[], text[], text[], boolean) FROM %I', v_role);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.idempotency_scrub_personal_data_triage(text[], text[], text[], text[]) FROM %I', v_role);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.idempotency_scrub_supplier_bank_last4(uuid) FROM %I', v_role);
  END LOOP;
END
$$;
GRANT EXECUTE ON FUNCTION ludy_kernel.idempotency_scrub_deleted_roadmap_signals(text[]) TO ludy_app;
GRANT EXECUTE ON FUNCTION ludy_kernel.idempotency_scrub_personal_data_roadmap_signals(text[], text[], text[], boolean) TO ludy_app;
GRANT EXECUTE ON FUNCTION ludy_kernel.idempotency_scrub_personal_data_triage(text[], text[], text[], text[]) TO ludy_app;
GRANT EXECUTE ON FUNCTION ludy_kernel.idempotency_scrub_supplier_bank_last4(uuid) TO ludy_app;
