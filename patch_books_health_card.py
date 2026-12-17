import re

with open('apps/app/src/components/books-health-card.tsx', 'r', encoding='utf-8') as f:
    code = f.read()

# remove lucide-react import
code = re.sub(r"import \{ AlertCircle \} from 'lucide-react';\n", "", code)

# replace runtime import with api import
code = re.sub(r"import \{ runtime \} from '\.\.\/lib\/runtime\.ts';\n", "import { orpc } from '../lib/api.ts';\n", code)

# replace <AlertCircle className="size-5" /> with an inline svg
svg = '<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="size-5"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>'
code = code.replace('<AlertCircle className="size-5" />', svg)

# replace runtime.query with orpc call
code = code.replace(
"""  const query = useQuery({
    queryKey: ['finance.books_health.summary', entity.legalEntityId],
    queryFn: async () => {
      return runtime.query('finance.books_health.summary', { legalEntityId: entity.legalEntityId });
    },
    enabled: entity.ready,
  });""",
"""  const query = useQuery({ ...orpc.financeBooksHealth.summary.queryOptions({ input: { legalEntityId: entity.legalEntityId } }), enabled: entity.ready });"""
)

with open('apps/app/src/components/books-health-card.tsx', 'w', encoding='utf-8') as f:
    f.write(code)
