import re

path_zod = 'packages/kernel-contract/src/payment-collection.ts'
with open(path_zod, 'r') as f:
    zod = f.read()

# Replace ^\d+(\.\d+)?$ with one that doesn't allow 0, 0.0, 0.00 etc or just refine the zod schema
zod = zod.replace("amount: z.string().regex(/^\\d+(\\.\\d+)?$/),", "amount: z.string().regex(/^(?!0(\\.0+)?$)\\d+(\\.\\d+)?$/),")

with open(path_zod, 'w') as f:
    f.write(zod)

