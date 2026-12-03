-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Email E5 (issue #542, plan docs/plan/email.md section 3.6, docs/plan/crove-os-kernel.md section 6, ADR-0017):
-- 1. ludy_kernel.contact_point: per-party contact endpoints (kind email/phone, value_norm not unique so SMEs sharing
--    addresses/phones work, source_trust, verified_at, erased_at), backfilled from ludy_kernel.party.email.
-- 2. Extend ludy_kernel.mail_suppression.reason CHECK constraint to include 'erasure' (non-liftable PDPL erasure hash
--    kept when a contact's personal data is erased) and allow double opt-in self-service lift on non-erasure rows.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_kernel.contact_point (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  party_id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'email' CHECK (kind IN ('email', 'phone')),
  -- Normalized value (lower-cased trimmed email, or folded phone). NOT unique across parties or rows.
  -- Cleared to NULL on PDPL erasure while keeping the row id so append-only consent events keep zero personal data.
  value_norm text CHECK (
    value_norm IS NULL OR (
      value_norm = pg_catalog.lower(pg_catalog.btrim(value_norm))
      AND pg_catalog.length(value_norm) BETWEEN 1 AND 320
    )
  ),
  source_trust text NOT NULL DEFAULT 'user' CHECK (source_trust IN ('external', 'user', 'system')),
  verified_at timestamptz,
  erased_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT contact_point_party_fk FOREIGN KEY (org_id, party_id) REFERENCES ludy_kernel.party (org_id, id) ON DELETE CASCADE,
  CONSTRAINT contact_point_erased_value_ck CHECK ((erased_at IS NULL) = (value_norm IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS contact_point_party_idx ON ludy_kernel.contact_point (org_id, party_id);
CREATE INDEX IF NOT EXISTS contact_point_lookup_idx ON ludy_kernel.contact_point (org_id, kind, value_norm) WHERE value_norm IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_kernel.contact_point');
REVOKE UPDATE ON ludy_kernel.contact_point FROM ludy_tenant;
GRANT UPDATE (value_norm, source_trust, verified_at, erased_at, updated_at) ON ludy_kernel.contact_point TO ludy_tenant;

-- Backfill existing party emails idempotently.
INSERT INTO ludy_kernel.contact_point (org_id, party_id, kind, value_norm, source_trust, created_at, updated_at)
SELECT p.org_id,
       p.id,
       'email',
       pg_catalog.lower(pg_catalog.btrim(p.email)),
       p.source_trust,
       p.created_at,
       p.updated_at
  FROM ludy_kernel.party p
 WHERE p.email IS NOT NULL
   AND pg_catalog.btrim(p.email) <> ''
   AND NOT EXISTS (
     SELECT 1
       FROM ludy_kernel.contact_point cp
      WHERE cp.org_id = p.org_id
        AND cp.party_id = p.id
        AND cp.kind = 'email'
        AND cp.value_norm = pg_catalog.lower(pg_catalog.btrim(p.email))
        AND cp.erased_at IS NULL
   );

-- Add 'erasure' to mail_suppression.reason and allow double opt-in confirmation (lifted_by IS NULL with lift_reason = 'double_opt_in')
-- to lift non-erasure suppressions.
DO $$
DECLARE
  v_con record;
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_kernel.mail_suppression'::pg_catalog.regclass
       AND contype = 'c'
       AND pg_catalog.pg_get_constraintdef(oid) LIKE '%erasure%'
  ) THEN
    FOR v_con IN
      SELECT conname
        FROM pg_catalog.pg_constraint
       WHERE conrelid = 'ludy_kernel.mail_suppression'::pg_catalog.regclass
         AND contype = 'c'
         AND pg_catalog.pg_get_constraintdef(oid) LIKE '%hard_bounce%'
    LOOP
      EXECUTE pg_catalog.format('ALTER TABLE ludy_kernel.mail_suppression DROP CONSTRAINT IF EXISTS %I', v_con.conname);
    END LOOP;
    ALTER TABLE ludy_kernel.mail_suppression
      ADD CONSTRAINT mail_suppression_reason_check CHECK (reason IN ('hard_bounce', 'complaint', 'unsubscribe_all', 'manual', 'provider', 'erasure'));
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_kernel.mail_suppression'::pg_catalog.regclass
       AND contype = 'c'
       AND conname = 'mail_suppression_lifted'
       AND pg_catalog.pg_get_constraintdef(oid) LIKE '%unsubscribe_all%'
  ) THEN
    ALTER TABLE ludy_kernel.mail_suppression DROP CONSTRAINT IF EXISTS mail_suppression_lifted;
    ALTER TABLE ludy_kernel.mail_suppression
      ADD CONSTRAINT mail_suppression_lifted CHECK (
        (
          lifted_at IS NULL
          AND lifted_by IS NULL
          AND lift_reason IS NULL
        )
        OR (
          lifted_at IS NOT NULL
          AND lift_reason IS NOT NULL
          AND reason <> 'erasure'
          AND (
            lifted_by IS NOT NULL
            OR (lift_reason = 'double_opt_in' AND scope = 'marketing' AND reason IN ('unsubscribe_all', 'complaint'))
          )
        )
      );
  END IF;
END $$;
