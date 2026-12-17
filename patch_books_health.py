import re

with open('modules/finance/src/books-health.ts', 'r', encoding='utf-8') as f:
    code = f.read()

# remove import
code = re.sub(r"import \{ filingPeriod \} from '\./domain/vat-return\.ts';\n", "", code)

# add VatFilingPeriod import if needed
code = re.sub(r"import \{ type FinanceBooksHealthResult, zFinanceBooksHealthInput \} from '\@ludy\/kernel-contract';", "import { type FinanceBooksHealthResult, zFinanceBooksHealthInput, type VatFilingPeriod } from '@ludy/kernel-contract';", code)


# replace: const kind = await filingPeriod(ctx);
new_kind = "const orgRow = await ctx.trx.selectFrom('ludy_kernel.tenant').select('vat_filing_period').where('org_id', '=', ctx.orgId).executeTakeFirst();\n    const kind = (orgRow?.vat_filing_period as VatFilingPeriod | null | undefined) ?? null;"

code = code.replace("const kind = await filingPeriod(ctx);", new_kind)

with open('modules/finance/src/books-health.ts', 'w', encoding='utf-8') as f:
    f.write(code)
