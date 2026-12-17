import os

path_index = 'modules/finance/src/index.ts'
with open(path_index, 'r') as f:
    index = f.read()

index = index.replace("import { financeUnusualEntriesQuery, unusualEntriesReview } from './unusual-entries.ts';", "import { financeUnusualEntriesQuery, unusualEntriesReview } from './unusual-entries.ts';\nimport { commands as paymentCollectionCommands } from './payment-collection.ts';")
with open(path_index, 'w') as f:
    f.write(index)

