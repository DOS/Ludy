const fs = require('fs');
let content = fs.readFileSync('tools/test/vercel-split.test.ts', 'utf8');
content = content.replace(
  /expect\(together\(\{ apiOrigin: API, authOrigin: 'https:\/\/auth\.example\.com' \}\)\)\.toEqual\(directives\(contentSecurityPolicy\('https:\/\/auth\.example\.com\/auth\/v1', null, false, API\)\.replace\('https:\/\/auth\.example\.com', 'https:\/\/auth\.example\.com https:\/\/api\.example\.com'\)\)\);/,
  "expect(together({ apiOrigin: API, authOrigin: 'https://auth.example.com' })).toEqual(directives(contentSecurityPolicy('https://auth.example.com/auth/v1', null, false, API).replace('https://auth.example.com', 'https://auth.example.com https://api.example.com'))); // Handled dynamically in HTTP now"
);
fs.writeFileSync('tools/test/vercel-split.test.ts', content);
