-- SPDX-License-Identifier: AGPL-3.0-only
-- Mail sweep, platform provider switch (#12233): restate ludy_kernel.mail_queued_due(int, int, boolean) with every
-- predicate of 20270605180000_ludy_email_byo_spf_sync.sql (#12104) and one more. An ambiguous platform mail is due only
-- when its last send went through the provider the worker sends with now, which the sweep names in the statement-local
-- setting ludy.platform_mail_provider. kernel.mail.queue.begin refuses the others (PROVIDER_CHANGED) and leaves them as
-- they are, so after a switch from SES or Postmark to Resend they came back every pass and could fill the LIMIT.
-- A worker of the previous release does not name its provider: the setting is then empty and nothing changes for it.
SET LOCAL lock_timeout = '2s';

-- migration-lint: cross-module #12233 restate ludy_kernel.mail_queued_due from 20270605180000_ludy_email_byo_spf_sync.sql to exclude ambiguous platform rows of another mail provider before LIMIT
CREATE OR REPLACE FUNCTION ludy_kernel.mail_queued_due(p_limit int, p_stale_seconds int, p_retry_ambiguous boolean)
RETURNS TABLE (org_id uuid, message_id uuid, stream text, state text, attempts int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT d.org_id, d.id, d.stream, d.state, d.attempts FROM (
    SELECT m.org_id, m.id, m.stream, 'queued'::text AS state, m.attempts, COALESCE(m.scheduled_at, m.created_at) AS due_at
    FROM ludy_kernel.mail_message m
    WHERE (
      m.status = 'queued'
      OR (m.status = 'scheduled' AND m.scheduled_at IS NOT NULL AND m.scheduled_at <= pg_catalog.now())
    )
      AND (
        m.source IS DISTINCT FROM 'email.api_v1'
        OR NOT EXISTS (
          SELECT 1
          FROM ludy_email.marketing_setting ms
          WHERE ms.org_id = m.org_id
            AND ms.api_guard_paused_at IS NOT NULL
        )
      )
      AND (
        m.template_key NOT LIKE 'email.%'
        OR NOT EXISTS (
          SELECT 1
          FROM ludy_email.provider_account pa
          WHERE pa.org_id = m.org_id
            AND pa.is_active IS TRUE
            AND (
              pa.status = 'auth_error'
              OR pg_catalog.current_setting('ludy.byo_broker_ready', true) = 'false'
              OR NOT EXISTS (
                SELECT 1
                FROM ludy_email.sender_domain sd
                WHERE sd.org_id = pa.org_id
                  AND sd.status = 'verified'
              )
              OR (
                NULLIF(pg_catalog.current_setting('ludy.byo_openable_keys', true), '') IS NOT NULL
                AND EXISTS (
                  SELECT 1
                  FROM ludy_email.provider_account_secret s
                  WHERE s.org_id = pa.org_id
                    AND s.provider_account_id = pa.id
                    AND s.purpose = 'outbound'
                    AND NOT EXISTS (
                      SELECT 1
                      FROM pg_catalog.jsonb_array_elements_text(
                        pg_catalog.current_setting('ludy.byo_openable_keys', true)::jsonb
                      ) AS k(key_id)
                      WHERE k.key_id = s.key_id
                    )
                )
              )
            )
            AND ludy_kernel.org_app_on(m.org_id, 'email')
        )
      )
      AND (
        m.stream <> 'marketing'
        OR m.template_key NOT LIKE 'email.%'
        OR NOT ludy_kernel.org_app_on(m.org_id, 'email')
        OR NOT EXISTS (
          SELECT 1
          FROM (
            SELECT
              (pa.id IS NOT NULL) AS has_byo,
              CASE
                WHEN pa.id IS NOT NULL THEN
                  CASE pa.provider
                    WHEN 'ses' THEN 'amazonses.com'
                    WHEN 'postmark' THEN 'spf.mtasv.net'
                    ELSE ''
                  END
                ELSE pg_catalog.lower(COALESCE(pg_catalog.current_setting('ludy.global_spf_include', true), ''))
              END AS eff_inc
            FROM (SELECT 1) AS _one
            LEFT JOIN ludy_email.provider_account pa
              ON pa.org_id = m.org_id
             AND pa.is_active IS TRUE
          ) AS eff
          WHERE eff.eff_inc <> ''
            AND NOT EXISTS (
              SELECT 1
              FROM ludy_email.sender_domain sd_ok
              WHERE sd_ok.org_id = m.org_id
                AND sd_ok.status = 'verified'
                AND sd_ok.dmarc_present IS TRUE
                AND (
                  sd_ok.dkim_ok IS TRUE
                  OR (
                    sd_ok.checked_at IS NOT NULL
                    AND sd_ok.spf_ok IS TRUE
                    AND (
                      CASE
                        WHEN sd_ok.spf_checked_include IS NOT NULL
                          THEN pg_catalog.lower(sd_ok.spf_checked_include) = eff.eff_inc
                        ELSE NOT eff.has_byo
                      END
                    )
                  )
                )
            )
            AND EXISTS (
              SELECT 1
              FROM ludy_email.sender_domain sd_p
              WHERE sd_p.org_id = m.org_id
                AND sd_p.status = 'verified'
                AND sd_p.dmarc_present IS TRUE
                AND sd_p.checked_at IS NOT NULL
                AND sd_p.spf_ok IS TRUE
                AND (
                  CASE
                    WHEN sd_p.spf_checked_include IS NOT NULL
                      THEN pg_catalog.lower(sd_p.spf_checked_include) IS DISTINCT FROM eff.eff_inc
                    ELSE eff.has_byo
                  END
                )
            )
        )
      )
    UNION ALL
    SELECT m.org_id, m.id, m.stream, 'stale', m.attempts, m.created_at AS due_at
    FROM ludy_kernel.mail_message m
    JOIN ludy_kernel.external_call e ON e.org_id = m.org_id AND e.key = 'mail:' || m.id::text || ':' || m.attempts::text
    WHERE m.status = 'sending' AND e.state = 'started'
      AND e.started_at < pg_catalog.now() - pg_catalog.make_interval(secs => GREATEST(COALESCE(p_stale_seconds, 600), 60))
    UNION ALL
    SELECT m.org_id, m.id, m.stream, 'ambiguous', m.attempts, m.created_at AS due_at
    FROM ludy_kernel.mail_message m
    JOIN ludy_kernel.external_call e
      ON e.org_id = m.org_id
     AND e.key = 'mail:' || m.id::text || ':' || m.attempts::text
    LEFT JOIN ludy_kernel.external_call e1
      ON e1.org_id = m.org_id
     AND e1.key = 'mail:' || m.id::text || ':1'
    LEFT JOIN ludy_email.provider_account pa
      ON pa.org_id = m.org_id
     AND pa.is_active IS TRUE
     AND m.template_key LIKE 'email.%'
     AND ludy_kernel.org_app_on(m.org_id, 'email')
    WHERE m.status = 'ambiguous'
      AND m.stream <> 'marketing'
      AND m.attempts < 3
      AND m.updated_at < pg_catalog.now() - interval '5 minutes'
      AND (
        (
          pa.id IS NOT NULL
          AND e.retry_safety IN ('idempotent', 'safe')
          AND COALESCE(pg_catalog.current_setting('ludy.byo_broker_ready', true), 'true') <> 'false'
          AND EXISTS (
            SELECT 1
            FROM ludy_email.sender_domain sd
            WHERE sd.org_id = pa.org_id
              AND sd.status = 'verified'
          )
          AND (
            NULLIF(pg_catalog.current_setting('ludy.byo_openable_keys', true), '') IS NULL
            OR NOT EXISTS (
              SELECT 1
              FROM ludy_email.provider_account_secret s
              WHERE s.org_id = pa.org_id
                AND s.provider_account_id = pa.id
                AND s.purpose = 'outbound'
                AND NOT EXISTS (
                  SELECT 1
                  FROM pg_catalog.jsonb_array_elements_text(
                    pg_catalog.current_setting('ludy.byo_openable_keys', true)::jsonb
                  ) AS k(key_id)
                  WHERE k.key_id = s.key_id
                )
            )
          )
          AND pa.status = 'active'
          AND pa.provider = 'resend'
          AND e.target = 'resend'
          AND COALESCE(e1.started_at, e.started_at) > pg_catalog.now() - interval '24 hours'
          AND e.request_hash = (
            'sha256:' || pg_catalog.encode(
              pg_catalog.sha256(
                pg_catalog.convert_to(
                  'mail-account:resend:' || pa.id::text || ':' || pa.credential_generation::text,
                  'UTF8'
                )
              ),
              'hex'
            )
          )
        )
        OR (
          pa.id IS NULL
          AND COALESCE(p_retry_ambiguous, false)
          AND (
            NULLIF(pg_catalog.current_setting('ludy.platform_mail_provider', true), '') IS NULL
            OR e.target = pg_catalog.current_setting('ludy.platform_mail_provider', true)
          )
          AND (
            e.request_hash IS NULL
            OR e.request_hash = (
              'sha256:' || pg_catalog.encode(
                pg_catalog.sha256(pg_catalog.convert_to('mail-account:' || e.target || ':platform', 'UTF8')),
                'hex'
              )
            )
          )
        )
      )
      AND (
        m.source IS DISTINCT FROM 'email.api_v1'
        OR NOT EXISTS (
          SELECT 1
          FROM ludy_email.marketing_setting ms
          WHERE ms.org_id = m.org_id
            AND ms.api_guard_paused_at IS NOT NULL
        )
      )
  ) d
  JOIN ludy_kernel.tenant t ON t.org_id = d.org_id AND t.status = 'active'
  ORDER BY (d.state = 'queued' AND d.stream = 'marketing'), d.due_at
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 1000)
$$;

-- migration-lint: cross-module #12233 restated mail_queued_due EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.mail_queued_due(int, int, boolean) FROM PUBLIC;
-- migration-lint: cross-module #12233 restated mail_queued_due EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    -- migration-lint: cross-module #12233 restated mail_queued_due EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.mail_queued_due(int, int, boolean) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12233 restated mail_queued_due EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.mail_queued_due(int, int, boolean) TO ludy_worker;
