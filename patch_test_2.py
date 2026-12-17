import re

with open('apps/kernel/test/finance-books-health.db.test.ts', 'r', encoding='utf-8') as f:
    code = f.read()

# fix id -> userId
code = code.replace("id: userId,", "userId: userId,")

# fix type cast and import
code = code.replace("import { financeCommands, financeQueries } from '@ludy/mod-finance';", "import { financeCommands, financeQueries } from '@ludy/mod-finance';\nimport type { FinanceBooksHealthResult } from '@ludy/kernel-contract';")
code = code.replace("const result = await rt.query('finance.books_health.summary', {", "const result = (await rt.query('finance.books_health.summary', {")
code = code.replace("}, { orgId: o.orgId, actor: asUser(o.owner) });", "}, { orgId: o.orgId, actor: asUser(o.owner) })) as FinanceBooksHealthResult;")

with open('apps/kernel/test/finance-books-health.db.test.ts', 'w', encoding='utf-8') as f:
    f.write(code)
