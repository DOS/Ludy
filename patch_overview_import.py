import re

with open('apps/app/src/routes/accounting-overview.tsx', 'r', encoding='utf-8') as f:
    code = f.read()

import_stmt = "import { BooksHealthCard } from '../components/books-health-card.tsx';\n"
if "BooksHealthCard" not in code.split("export function")[0]:
    code = code.replace("import { AccountingWorkbench } from '../components/accounting-workbench.tsx';", import_stmt + "import { AccountingWorkbench } from '../components/accounting-workbench.tsx';")

with open('apps/app/src/routes/accounting-overview.tsx', 'w', encoding='utf-8') as f:
    f.write(code)
