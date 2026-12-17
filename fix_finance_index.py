import re

path_index = 'modules/finance/src/index.ts'
with open(path_index, 'r') as f:
    index = f.read()

if 'import { commands as paymentCollectionCommands } from' not in index:
    index = index.replace("import { unusualEntriesReview } from './unusual-entries.ts';", "import { unusualEntriesReview } from './unusual-entries.ts';\nimport { commands as paymentCollectionCommands } from './payment-collection.ts';")
    index = index.replace(" unusualEntriesReview];", " unusualEntriesReview, ...paymentCollectionCommands];")
    with open(path_index, 'w') as f:
        f.write(index)

