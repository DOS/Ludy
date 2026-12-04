-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #6327 backfill/supersession step (separated from 20270419050000 DDL so ALTER TABLE does not hold
-- ACCESS EXCLUSIVE across live-token history lookups, and touching only unconsumed non-expired tokens).
SET LOCAL lock_timeout = '2s';

-- Backfill consent_event_id and mail_id only on live confirmable tokens so suppression/ordering checks
-- match the exact originating consent_event and preserve same-mail retry tokens on migration re-runs.
UPDATE ludy_email.opt_in_token ot
   SET consent_event_id = COALESCE(
         ot.consent_event_id,
         CASE
           WHEN EXISTS (
             SELECT 1
               FROM ludy_kernel.mail_message mm
              WHERE mm.org_id = ot.org_id
                AND mm.source = 'email.signup.confirm'
                AND mm.source_id = ot.id
           ) THEN COALESCE(
             (
               SELECT ce.id
                 FROM ludy_email.consent_event ce
                WHERE ce.org_id = ot.org_id
                  AND ce.contact_point_id = ot.contact_point_id
                  AND ce.topic_id = ot.topic_id
                  AND ce.action = 'opt_in'
                  AND ce.basis = 'double_opt_in'
                  AND ce.occurred_at = ot.created_at
                ORDER BY (ce.source = ot.source) DESC, ce.created_at DESC, ce.id DESC
                LIMIT 1
             ),
             (
               SELECT ce.id
                 FROM ludy_email.consent_event ce
                WHERE ce.org_id = ot.org_id
                  AND ce.contact_point_id = ot.contact_point_id
                  AND ce.topic_id = ot.topic_id
                  AND ce.action = 'opt_in'
                  AND ce.basis = 'double_opt_in'
                  AND ce.created_at <= ot.created_at
                ORDER BY (ce.source = ot.source) DESC, ce.created_at DESC, ce.id DESC
                LIMIT 1
             ),
             (
               SELECT ce.id
                 FROM ludy_email.consent_event ce
                WHERE ce.org_id = ot.org_id
                  AND ce.contact_point_id = ot.contact_point_id
                  AND ce.topic_id = ot.topic_id
                  AND ce.action = 'opt_in'
                  AND ce.basis = 'double_opt_in'
                  AND ce.created_at >= ot.created_at
                ORDER BY (ce.source = ot.source) DESC, ce.created_at ASC, ce.id ASC
                LIMIT 1
             )
           )
           WHEN ot.source LIKE 'import:%' THEN (
             SELECT CASE
                      WHEN pg_catalog.count(*) = 1 AND pg_catalog.bool_and(sub.is_live AND sub.is_import)
                        THEN (pg_catalog.array_agg(sub.id))[1]
                      ELSE NULL::uuid
                    END
               FROM (
                 SELECT ce.id,
                        (ce.source LIKE 'import:%') AS is_import,
                        NOT EXISTS (
                          SELECT 1
                            FROM ludy_email.consent_event stop_ce
                           WHERE stop_ce.org_id = ot.org_id
                             AND stop_ce.contact_point_id = ot.contact_point_id
                             AND stop_ce.topic_id = ot.topic_id
                             AND stop_ce.created_at <= ot.created_at
                             AND (
                               stop_ce.action IN ('opt_out', 'confirm')
                               OR (stop_ce.action = 'opt_in' AND stop_ce.basis <> 'double_opt_in')
                             )
                             AND (stop_ce.created_at, stop_ce.id) > (ce.created_at, ce.id)
                        ) AS is_live
                   FROM ludy_email.consent_event ce
                  WHERE ce.org_id = ot.org_id
                    AND ce.contact_point_id = ot.contact_point_id
                    AND ce.topic_id = ot.topic_id
                    AND ce.action = 'opt_in'
                    AND ce.basis = 'double_opt_in'
                    AND ce.created_at <= ot.created_at
               ) AS sub
           )
           ELSE NULL::uuid
         END
       ),
       mail_id = COALESCE(
         ot.mail_id,
         (
           SELECT mm.id
             FROM ludy_kernel.mail_message mm
            WHERE mm.org_id = ot.org_id
              AND mm.source = 'email.signup.confirm'
              AND mm.source_id = ot.id
            LIMIT 1
         )
       ),
       to_hash = COALESCE(
         ot.to_hash,
         (
           SELECT ludy_kernel.mail_address_hash(cp.value_norm)
             FROM ludy_kernel.contact_point cp
            WHERE cp.org_id = ot.org_id
              AND cp.id = ot.contact_point_id
              AND cp.erased_at IS NULL
              AND cp.value_norm IS NOT NULL
         )
       )
 WHERE ot.consumed_at IS NULL
   AND ot.expires_at > pg_catalog.now()
   AND (
     ot.consent_event_id IS NULL
     OR ot.mail_id IS NULL
     OR ot.to_hash IS NULL
   );

-- Supersede unconsumed non-expired tokens replaced by a newer token of a different mail or invalidated by
-- any subsequent consent_event (including newer queued double_opt_in CSV imports not yet sent by worker).
UPDATE ludy_email.opt_in_token ot
   SET consumed_at = pg_catalog.now()
  FROM (
    SELECT t.org_id,
           t.id,
           COALESCE(orig.created_at, t.created_at) AS origin_at,
           COALESCE(orig.id, t.id) AS origin_id
      FROM ludy_email.opt_in_token t
      LEFT JOIN ludy_email.consent_event orig
        ON orig.org_id = t.org_id
       AND orig.id = t.consent_event_id
     WHERE t.consumed_at IS NULL
       AND t.expires_at > pg_catalog.now()
  ) meta
 WHERE ot.org_id = meta.org_id
   AND ot.id = meta.id
   AND ot.consumed_at IS NULL
   AND ot.expires_at > pg_catalog.now()
   AND (
     EXISTS (
       SELECT 1
         FROM ludy_email.opt_in_token ot2
        WHERE ot2.org_id = ot.org_id
          AND ot2.contact_point_id = ot.contact_point_id
          AND ot2.topic_id = ot.topic_id
          AND ot2.consumed_at IS NULL
          AND (ot2.created_at, ot2.id) > (ot.created_at, ot.id)
          AND (ot.mail_id IS NULL OR ot2.mail_id IS DISTINCT FROM ot.mail_id)
          AND (ot.consent_event_id IS NULL OR ot2.consent_event_id IS DISTINCT FROM ot.consent_event_id)
     )
     OR EXISTS (
       SELECT 1
         FROM ludy_email.consent_event ce
        WHERE ce.org_id = ot.org_id
          AND ce.contact_point_id = ot.contact_point_id
          AND ce.topic_id = ot.topic_id
          AND ce.id IS DISTINCT FROM ot.consent_event_id
          AND (ce.created_at, ce.id) > (meta.origin_at, meta.origin_id)
     )
     OR EXISTS (
       SELECT 1
         FROM (
           SELECT ce.action, ce.basis
             FROM ludy_email.consent_event ce
            WHERE ce.org_id = ot.org_id
              AND ce.contact_point_id = ot.contact_point_id
              AND ce.topic_id = ot.topic_id
            ORDER BY ce.created_at DESC, ce.id DESC
            LIMIT 1
         ) latest_ce
        WHERE latest_ce.action IN ('opt_out', 'confirm')
           OR (latest_ce.action = 'opt_in' AND latest_ce.basis <> 'double_opt_in')
     )
     OR ot.consent_event_id IS NULL
   );
