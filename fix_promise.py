import os

file = 'apps/app/src/routes/my-work.tsx'
with open(file, 'r') as f:
    content = f.read()

# Replace:
# let resolveComplete: ((res: TodoCompleteResult | null) => void) | undefined;
# ...
# const completeOutcome = new Promise<TodoCompleteResult | null>((resolve) => {
#   resolveComplete = resolve;
# });
# With:
# let resolveComplete: ((res: TodoCompleteResult | null) => void) | undefined;
# ...
# const { promise: completeOutcome, resolve } = Promise.withResolvers<TodoCompleteResult | null>();
# resolveComplete = resolve;

import re
content = re.sub(
    r'const completeOutcome = new Promise<TodoCompleteResult \| null>\(\(resolve\) => \{\s*resolveComplete = resolve;\s*\}\);',
    r'const { promise: completeOutcome, resolve } = Promise.withResolvers<TodoCompleteResult | null>();\n        resolveComplete = resolve;',
    content
)

with open(file, 'w') as f:
    f.write(content)
