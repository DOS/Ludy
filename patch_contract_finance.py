import re

with open('packages/kernel-contract/src/contract-finance.ts', 'r', encoding='utf-8') as f:
    code = f.read()

addition = """  financeBooksHealth: {
    summary: oc.input(zFinanceBooksHealthInput).output(zFinanceBooksHealthResult),
  },
"""

code = code.replace("  financeOverview: {", addition + "  financeOverview: {")

# also need to import
import_stmt = "import { zFinanceBooksHealthInput, zFinanceBooksHealthResult } from './finance-books-health.ts';\n"
code = code.replace("import { zFinanceOverviewExplainAsk, zFinanceOverviewInput, zFinanceOverview, zOverviewExplanation }", import_stmt + "import { zFinanceOverviewExplainAsk, zFinanceOverviewInput, zFinanceOverview, zOverviewExplanation }")

with open('packages/kernel-contract/src/contract-finance.ts', 'w', encoding='utf-8') as f:
    f.write(code)
