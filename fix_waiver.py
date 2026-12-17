import re

path_migration = 'supabase/migrations/20270528120000_ludy_finance_payment_collection.sql'
with open(path_migration, 'r') as f:
    sql = f.read()

sql = sql.replace('CREATE OR REPLACE FUNCTION ludy_kernel.org_purge(p_min_days integer)', '-- cross-module waiver for ludy_kernel: org_purge restates the full cross-module table list to include payment_collection_intent and virtual_account_assignment\nCREATE OR REPLACE FUNCTION ludy_kernel.org_purge(p_min_days integer)')

sql = sql.replace('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;', '-- cross-module waiver for ludy_kernel: restated org_purge EXECUTE matrix: revoke from PUBLIC\nREVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;')

sql = sql.replace('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM authenticated, anon;', '-- cross-module waiver for ludy_kernel: restated org_purge EXECUTE matrix: revoke from non-owner roles\nREVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM authenticated, anon;')

sql = sql.replace('GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;', '-- cross-module waiver for ludy_kernel: restated org_purge EXECUTE matrix: grant to ludy_worker only\nGRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;')

with open(path_migration, 'w') as f:
    f.write(sql)
