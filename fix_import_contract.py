import re

with open('packages/kernel-contract/src/contract-finance.ts', 'r', encoding='utf-8') as f:
    code = f.read()

import_stmt = "import { zFinanceBooksHealthInput, zFinanceBooksHealthResult } from './finance-books-health.ts';\n"
if "zFinanceBooksHealthInput" not in code.split("import ")[0]:
    code = import_stmt + code

with open('packages/kernel-contract/src/contract-finance.ts', 'w', encoding='utf-8') as f:
    f.write(code)
