-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #6784 slice 3, Refs #6780): a household on the income method files the quarterly 01/CNKD too.
-- Decree 68/2026/ND-CP Art. 10.2.b: the income method pays VAT and provisional PIT with each quarterly return, on the same form as the percentage method, then finalizes the year on 02/CNKD-TNCN-QTT. The form row of
-- ludy_finance.household_return_form_version lists the PIT methods whose households file it, so every version of 01/CNKD in force gains `income`. A version retired from a date (an empty list) stays retired.
-- Idempotent (a row that already lists `income` is left alone); no DDL; applied files stay untouched. This is the form's applicability only: the provisional PIT of the income method is HELD by the worksheet until the
-- accountant (#61) says which rate and base Art. 10.2.b means, and the sheet carries an unconfirmed `rule` entry for it, so the form row's status is not touched.
--
-- Order: this file must be numbered after the one that inserts the Circular 50 version (2026.2) of the form (#6785), whose ON CONFLICT clause sets the list of methods of its own row; merge after it and run
-- `pnpm migration:rebase`.
SET LOCAL lock_timeout = '2s';

UPDATE ludy_finance.household_return_form_version
SET pit_methods = ARRAY['percentage', 'income']::text[]
WHERE form = '01/CNKD'
  AND cardinality(pit_methods) > 0
  AND NOT ('income' = ANY (pit_methods));
