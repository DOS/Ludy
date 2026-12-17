import re

path_migration = 'supabase/migrations/20270528120000_ludy_finance_payment_collection.sql'
with open(path_migration, 'r') as f:
    sql = f.read()

sql = sql.replace('-- cross-module waiver for ludy_kernel:', '-- migration-lint: cross-module waiver for ludy_kernel:')
with open(path_migration, 'w') as f:
    f.write(sql)
