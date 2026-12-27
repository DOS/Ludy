-- SPDX-License-Identifier: AGPL-3.0-only
-- A narrow suppression scope for the follow-up email (#12178): `followup` stops only the mail of source `meetings.followup` to an address on the kernel send path, so a person who asks to stop thank-you emails after a meeting still gets
-- the invoices and quotes the org sends them (which can be legally required). Readers outside the send path (campaigns, audiences, sequences and others, #12195) still treat any live row as a block. `all` and `marketing` are unchanged. Idempotent: the scope CHECK is replaced only while it does not name `followup`.
SET LOCAL lock_timeout = '2s';

DO $$
DECLARE
  v_con record;
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_kernel.mail_suppression'::pg_catalog.regclass
       AND contype = 'c'
       AND conname <> 'mail_suppression_lifted'
       AND pg_catalog.pg_get_constraintdef(oid) LIKE '%scope%'
       AND pg_catalog.pg_get_constraintdef(oid) LIKE '%followup%'
  ) THEN
    FOR v_con IN
      SELECT conname
        FROM pg_catalog.pg_constraint
       WHERE conrelid = 'ludy_kernel.mail_suppression'::pg_catalog.regclass
         AND contype = 'c'
         AND conname <> 'mail_suppression_lifted'
         AND pg_catalog.pg_get_constraintdef(oid) LIKE '%scope%'
         AND pg_catalog.pg_get_constraintdef(oid) LIKE '%marketing%'
         AND pg_catalog.pg_get_constraintdef(oid) NOT LIKE '%lifted_at%'
    LOOP
      EXECUTE pg_catalog.format('ALTER TABLE ludy_kernel.mail_suppression DROP CONSTRAINT IF EXISTS %I', v_con.conname);
    END LOOP;
    ALTER TABLE ludy_kernel.mail_suppression
      ADD CONSTRAINT mail_suppression_scope_check CHECK (scope IN ('all', 'marketing', 'followup'));
  END IF;
END $$;
