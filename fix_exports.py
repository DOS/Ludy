import os

path_contract_index = 'packages/kernel-contract/src/index.ts'
with open(path_contract_index, 'a') as f:
    f.write("\nexport * from './payment-collection.ts';\n")

# Wait, `apps/kernel/src/payment-collection-hook.ts` needs to be imported or wired somewhere.
# Typically, webhook handlers are imported in `apps/kernel/src/http.ts` or `apps/kernel/src/kernel.ts`.
