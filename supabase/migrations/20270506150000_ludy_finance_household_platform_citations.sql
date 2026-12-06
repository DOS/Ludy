-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #6785, Refs #6780): household return form versions, threshold citation and confidence corrections.
-- Idempotent; applied files stay untouched.
--
--   1. Split the single 01/CNKD version row from 2026-01-01 into:
--      - 2026.1 (effective 2026-01-01, through 2026-05-12 / Q1 2026): Circular 18/2026/TT-BTC.
--      - 2026.2 (effective 2026-05-13): Circular 50/2026/TT-BTC.
--   2. Correct einvoice_mandatory_revenue to effective 2026-01-01 citing Decree 68/2026/ND-CP Art. 8.5 as amended by Decree 141/2026/ND-CP.
--   3. Mark 02/CNKD-TNCN-QTT as commentary (medium confidence: Circular 89/2026/TT-BTC text not yet read in primary form).
--   Note: the 50,000 VND small-tax exemption is enforced in domain/household-qtt.ts and household-return.ts and cites Decree 252/2026/ND-CP Art. 32.2.b.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Split 01/CNKD into Circular 18 (2026-01-01) and Circular 50 (2026-05-13)
-- ---------------------------------------------------------------------------
UPDATE ludy_finance.household_return_form_version
SET source = 'Form 01/CNKD under Circular 18/2026/TT-BTC (in force 2026-01-01 to 2026-05-12, Q1 2026; superseded by Circular 50/2026/TT-BTC on 2026-05-13). 01/TKN-CNKD (Circular 89/2026) is the revenue notice of a household at or under the threshold; the yearly settlement of the income method is 02/CNKD-TNCN-QTT. Research 2026-11-18, cross-checked; accountant delegated (#3710); split 2026-12-06 (#6785)',
    status = 'confirmed'
WHERE form = '01/CNKD' AND version = '2026.1' AND effective_from = DATE '2026-01-01';

INSERT INTO ludy_finance.household_return_form_version (form, version, effective_from, name, pit_methods, source, status) VALUES
  ('01/CNKD', '2026.2', DATE '2026-05-13', 'Tờ khai thuế đối với hộ kinh doanh, cá nhân kinh doanh (01/CNKD)', ARRAY['percentage']::text[],
   'Form 01/CNKD under Circular 50/2026/TT-BTC (in force 2026-05-13), replacing the Circular 18/2026 version. 01/TKN-CNKD (Circular 89/2026) is the revenue notice of a household at or under the threshold; the yearly settlement of the income method is 02/CNKD-TNCN-QTT. Research 2026-11-18, cross-checked; accountant delegated (#3710); split 2026-12-06 (#6785)',
   'confirmed')
ON CONFLICT (form, version) DO UPDATE SET
  effective_from = EXCLUDED.effective_from,
  name = EXCLUDED.name,
  pit_methods = EXCLUDED.pit_methods,
  source = EXCLUDED.source,
  status = EXCLUDED.status;

-- ---------------------------------------------------------------------------
-- 2. E-invoice threshold row: Decree 68 Art. 8.5 as amended by Decree 141, effective 2026-01-01
-- ---------------------------------------------------------------------------
DELETE FROM ludy_finance.household_threshold
WHERE code = 'einvoice_mandatory_revenue' AND effective_from = DATE '2026-07-01';

INSERT INTO ludy_finance.household_threshold (code, effective_from, amount, source, status) VALUES
  ('einvoice_mandatory_revenue', DATE '2026-01-01', 1000000000,
   'Decree 68/2026/ND-CP Art. 8.5 as amended by Decree 141/2026/ND-CP, effective 2026-01-01: e-invoices mandatory above 1 billion VND a year. Research 2026-11-18, cross-checked; accountant delegated (#3710); citation and date corrected 2026-12-06 (#6785)',
   'confirmed')
ON CONFLICT (code, effective_from) DO UPDATE SET
  amount = EXCLUDED.amount,
  source = EXCLUDED.source,
  status = EXCLUDED.status;

-- ---------------------------------------------------------------------------
-- 3. 02/CNKD-TNCN-QTT: mark medium confidence (commentary) until Circular 89 primary text is read
-- ---------------------------------------------------------------------------
UPDATE ludy_finance.household_return_form_version
SET status = 'commentary',
    source = 'Form 02/CNKD-TNCN-QTT, Circular 89/2026/TT-BTC Phu luc I (in force 2026-07-01); basis Circular 18/2026/TT-BTC Art. 4(1)(c); due by 31 March of the next year (Decree 68/2026 Art. 8(3)(c)). Medium confidence: Circular 89/2026/TT-BTC text not yet read in primary form, so row stays commentary (#6785)'
WHERE form = '02/CNKD-TNCN-QTT' AND version = '2026.1';
