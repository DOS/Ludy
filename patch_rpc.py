import re

with open('apps/kernel/src/rpc.ts', 'r', encoding='utf-8') as f:
    code = f.read()

import_stmt = "import { type FinanceBooksHealthResult } from '@ludy/kernel-contract';\n"
code = code.replace("import { type FinanceOverview }", import_stmt + "import { type FinanceOverview }")

addition = """    financeBooksHealth: {
      summary: os.financeBooksHealth.summary.handler(({ context, input }) => inFinance(context, (orgId, actor) => runtime.query<FinanceBooksHealthResult>('finance.books_health.summary', input, { actor, orgId }))),
    },
"""

code = code.replace("    financeOverview: {", addition + "    financeOverview: {")

with open('apps/kernel/src/rpc.ts', 'w', encoding='utf-8') as f:
    f.write(code)
