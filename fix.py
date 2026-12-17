import re
import os

path_migration = 'supabase/migrations/20270528120000_ludy_finance_payment_collection.sql'
with open(path_migration, 'r') as f:
    sql = f.read()

# Append org_purge with modifications
with open('org_purge.sql', 'r') as f:
    purge = f.read()

purge = purge.replace("'ludy_finance.document_request_item', 'ludy_finance.document_request',", "'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.document_request_item', 'ludy_finance.document_request',")
sql += '\n' + purge
with open(path_migration, 'w') as f:
    f.write(sql)

path_offboarding = 'packages/kernel/src/offboarding.ts'
with open(path_offboarding, 'r') as f:
    offboarding = f.read()

offboarding = offboarding.replace("    'ludy_finance.misa_amis_push',", "    'ludy_finance.misa_amis_push',\n    'ludy_finance.payment_collection_intent',\n    'ludy_finance.virtual_account_assignment',")
with open(path_offboarding, 'w') as f:
    f.write(offboarding)

path_manifest = 'modules/finance/src/manifest.ts'
with open(path_manifest, 'r') as f:
    manifest = f.read()

manifest = manifest.replace("  'bank_feed_pull',", "  'bank_feed_pull',\n  'payment_collection_intent',\n  'virtual_account_assignment',")
# Also need to add their columns in FINANCE_MANIFEST
manifest = manifest.replace("    virtual_account: [", "    virtual_account_assignment: [\n      'org_id', 'id', 'account_id', 'bank_name', 'reference_id', 'is_active', 'created_at'\n    ],\n    payment_collection_intent: [\n      'org_id', 'id', 'amount', 'currency', 'status', 'reference_id', 'created_at'\n    ],\n    virtual_account: [")
with open(path_manifest, 'w') as f:
    f.write(manifest)

