import re

with open('packages/kernel-contract/src/contract.ts', 'r', encoding='utf-8') as f:
    code = f.read()

code = code.replace("  financeOverview: typeof financeContractParts.financeOverview;", "  financeBooksHealth: typeof financeContractParts.financeBooksHealth;\n  financeOverview: typeof financeContractParts.financeOverview;")
code = code.replace("  financeOverview: financeContractParts.financeOverview,", "  financeBooksHealth: financeContractParts.financeBooksHealth,\n  financeOverview: financeContractParts.financeOverview,")

with open('packages/kernel-contract/src/contract.ts', 'w', encoding='utf-8') as f:
    f.write(code)
