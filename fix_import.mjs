import fs from 'node:fs';
let content = fs.readFileSync('e2e/tests/layout-a11y-data.spec.ts', 'utf8');
content = content.replace("import { connectSandboxChannel } from '../lib/social-channels.ts';", "import { confirmUnverifiedSignature } from '../lib/inbox.ts';\nimport { connectSandboxChannel } from '../lib/social-channels.ts';");
fs.writeFileSync('e2e/tests/layout-a11y-data.spec.ts', content);
