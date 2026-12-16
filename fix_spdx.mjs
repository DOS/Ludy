import fs from 'node:fs';

const files = ['e2e/tests/layout-a11y-empty.spec.ts', 'e2e/tests/layout-a11y-data.spec.ts'];
for (const f of files) {
  let content = fs.readFileSync(f, 'utf8');
  if (!content.includes('SPDX-License-Identifier')) {
    fs.writeFileSync(f, '// SPDX-License-Identifier: AGPL-3.0-only\n' + content);
  }
}
