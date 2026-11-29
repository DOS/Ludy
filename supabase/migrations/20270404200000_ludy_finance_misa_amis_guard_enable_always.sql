-- SPDX-License-Identifier: AGPL-3.0-only
-- Follow-up items 3 and 4 from #3884 (Refs #3910):
--   3. Keep ludy_finance.misa_amis_connection.misa_amis_connection_guard set to ENABLE ALWAYS
--      (idempotent re-assertion matching b_legal_entity; also applied in 20270122150000_crove_finance_misa_connection_guard_closed.sql).
--   4. Migration comment clarification: 20270118100000_crove_finance_misa_amis_connection.sql (lines 10-11)
--      remains untouched because it is already applied; in runtime behavior, connecting over an already-connected
--      entity (same product) keeps the same channel_connection, misa_amis_connection row, and org_company_code
--      while replacing the sealed access code, whereas reconnecting after a disconnect creates a new
--      channel_connection, misa_amis_connection row, and org_company_code.

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.misa_amis_connection
  ENABLE ALWAYS TRIGGER misa_amis_connection_guard;
