// Protected-path detection for the Decision 7 review flow (plan §10, gate G6; External-tenant gate T15).
// No dependencies, one file: CI copies this script from the base branch before running it, so a PR cannot
// change what counts as protected for its own run.
//
// Usage: node tools/ci/protected-paths.mjs <base-sha> <head-sha>
//   Prints the protected files changed between the merge base and head, and writes `protected=true|false`
//   to $GITHUB_OUTPUT and a table to $GITHUB_STEP_SUMMARY when those are set. Exits 0 either way; a git
//   failure throws, so the CI step fails closed.
//
// Detection uses paths only, never file contents: contents can be hidden from `git diff` (for example by a
// `-diff` or `binary` attribute in .gitattributes), and keyword scans are easy to evade.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Path rules. Each entry is [regex on the repo-relative path, reason].
export const PROTECTED_PATHS = [
  // CI, repository config and the agent harness.
  [/^\.github\/workflows\//, 'CI workflow'],
  [/^\.github\/actions\//, 'CI action'],
  [/^\.github\/codeql\//, 'CodeQL scan config'],
  [/^\.github\/CODEOWNERS$/, 'code owners'],
  [/^\.githooks\//, 'git hook'],
  [/^tools\/install-git-hooks\.mjs$/, 'git hook installer'],
  // Runs on the production host with root-equivalent rights (the docker group), from every release tag.
  [/^tools\/deploy\//, 'deploy pipeline'],
  [/(^|\/)\.gitattributes$/, 'git attributes'],
  [/^\.gitmodules$/, 'git submodules'],
  [/^\.claude\/settings[^/]*$/, 'agent harness settings'],
  [/^\.claude\/hooks\//, 'agent harness hook'],
  [/^\.claude\/agents\//, 'agent definition'],
  // Antigravity workspace customizations: enumerate policy paths explicitly so .agents/worktrees/ stays unprotected.
  [/^\.agents\/settings(\/|[^/]*$)/, 'agent harness settings'],
  [/^\.agents\/hooks(\/|(\.local)?\.json$)/, 'agent harness hook'],
  [/^\.agents\/agents\//, 'agent definition'],
  [/^\.agents\/rules\//, 'agent policy'],
  [/^\.agents\/(AGENTS|GEMINI)\.md$/, 'agent policy'],
  [/^\.agents\/skills(\/|\.json$)/, 'agent skill'],
  [/^\.agents\/workflows\//, 'agent workflow'],
  [/^\.agents\/plugins(\/|\.json$)/, 'agent plugin'],
  [/^\.agents\/mcp_config\.json$/, 'agent tool config'],
  [/^\.agent\//, 'agent harness and policy'],
  [/^\.mcp\.json$/, 'agent tool config'],
  [/^CLAUDE\.md$/, 'agent policy'],
  [/^AGENTS\.md$/, 'agent policy'],
  [/^GEMINI\.md$/, 'agent policy'],
  [/^docs\/product-owner-config\.md$/, 'Product Owner authority config'],
  // Dependencies and test runners: they decide what code and which tests run in CI.
  // Every package.json: `exports`/`main`/`imports` can repoint a package the invariant suite imports,
  // and `scripts`/`pnpm` fields run code, all without touching the lockfile.
  [/(^|\/)package\.json$/, 'package manifest'],
  [/^pnpm-lock\.yaml$/, 'lockfile'],
  [/^pnpm-workspace\.yaml$/, 'workspace and dependency catalog'],
  [/(^|\/)\.npmrc$/, 'package manager config'],
  [/^vitest(\.[a-z]+)?\.(config|workspace)\.[cm]?[jt]s$/, 'test runner config'],
  // The Playwright config and global setup decide which e2e tests run (`testIgnore`, `grep`, a setup that exits
  // early), so they count as test runner config in any directory.
  [/(^|\/)playwright(\.[a-z]+)?\.config\.[cm]?[jt]s$/, 'test runner config'],
  [/(^|\/)global-(setup|teardown)\.[cm]?[jt]s$/, 'test runner global setup'],
  // The db project's template database (#9386): its setup decides which test databases a migration really builds.
  [/^tools\/test-db\//, 'test runner global setup'],
  // This gate itself: the detection script and the invariant suite.
  [/^tools\/ci\//, 'protected-path gate'],
  [/(^|\/)test\/invariant\//, 'invariant suite'],
  // The pgTAP runner of the modules' tests (#1643): it decides which of them run. Its runner, TAP check and vendored
  // pgTAP live in packages/db/test/invariant/pgtap/, covered above.
  [/^packages\/db\/test\/pgtap\.db\.test\.ts$/, 'pgTAP runner'],
  // Context, policy and authorization: the one write path, context entry, approval policy, identity, HTTP edge.
  [/^packages\/kernel-runtime\/src\//, 'command runtime (context and authorization)'],
  [/^packages\/db\/src\/context\//, 'database context'],
  [/^packages\/db\/src\/index\.ts$/, 'database context guards'],
  [/^packages\/db\/src\/migrate\.ts$/, 'migration runner and hardening guard'],
  [/^packages\/kernel\/src\/(approval|identity)\.ts$/, 'approval policy or identity'],
  // The table of the Engage proposal kinds: the approval policy reads it to know which commands wait for a person, so a kind added or dropped there changes who must approve what (#4160).
  [/^packages\/kernel-contract\/src\/engage-proposals\.ts$/, 'Engage proposal kinds (approval policy membership)'],
  [/(^|\/)auth(\/|\.ts$|-[^/]*\.ts$)/, 'authentication'],
  [/^apps\/kernel\/src\/(auth|sessions)[^/]*\.ts$/, 'identity adapter'],
  [/^apps\/kernel\/src\/(http|[^/]*-webhook|misa-amis-callback)\.ts$/, 'HTTP edge (authentication, inbound secret)'],
  [/^apps\/kernel\/src\/oauth-(server|adapter)\.ts$/, 'OAuth 2.1 authorization server'],
  [/^apps\/kernel\/src\/mcp-(endpoint|protocol|engage-write|proposal-tools|wake[^/]*)\.ts$/, 'MCP edge, write/proposal tools and wake-up webhook'],
  [/^apps\/kernel\/src\/partner-api-v1\.ts$/, 'Accounting Partner Connect v1 HTTP edge'],
  [/^apps\/kernel\/src\/(public-edge|public-page-gate|document-request-link|balance-confirm-link|sign-link|sign-direct-link|sign-public-hub|review-link|quote-link|order-link|customer-portal-link|feedback-link|gift-card-link|help-center-public|report-link|minutes-link|notes-share-link|booking-page|short-link|campaign-qr-link|bio-page|landing-page-http|web-chat-http|email-signup|email-unsubscribe|email-unsubscribe-tokens|email-click|calendar-feed|booking-feed|projects-public-roadmap|projects-portal|projects-intake-link|projects-work-order-link|projects-calendar-feed|notes-todo-feed|hr-preboarding-http|hr-interview-booking-http|hr-careers-http|hr-kiosk-http|email-open|sign-api-v1|email-api-v1|social-api-v1)\.ts$/, 'public-link capability resolver'],
  [/^apps\/kernel\/src\/(media-ticket|email-preview-ticket|mail-preview-ticket|stream)\.ts$/, 'ticket and SSE stream edge'],
  [/^apps\/kernel\/src\/credentials\.ts$/, 'credential broker'],
  [/^apps\/kernel\/src\/credential-reseal\.ts$/, 'credential and key rotation resealer'],
  [/^apps\/kernel\/src\/email-provider-rpc\.ts$/, 'BYO email provider credential sealing and health check'],
  [/^apps\/kernel\/src\/meeting-platform-credential\.ts$/, 'meeting platform OAuth credential lifecycle'],
  [/^apps\/kernel\/src\/export-seal\.ts$/, 'export sealing'],
  [/^apps\/kernel\/src\/media-seal\.ts$/, 'media sealing'],
  // Sandboxes, vision gateway, media wrapper, browser extension trust boundary, and desktop trust boundary.
  [/^apps\/extract\/src\/sandbox\.ts$/, 'extraction parser sandbox'],
  [/^apps\/extract\/src\/mail-mime\.ts$/, 'Ludy Mail MIME parser and HTML pre-sanitizer trust boundary'],
  [/^apps\/extract\/src\/seal\.ts$/, 'PDF inspection and sealing'],
  [/^apps\/extract\/src\/image-vision\.ts$/, 'vision image metadata stripping and bounds'],
  [/^packages\/agent\/src\/external-agent-(http|port)\.ts$/, 'external agent gateway client, auth, and vision trust boundary'],
  [/^apps\/media\/src\/ffmpeg\.ts$/, 'media processing wrapper'],
  [/^apps\/extension\/src\/manifest-policy\.ts$/, 'extension manifest permission policy'],
  [/^apps\/extension\/manifest\.json$/, 'extension shipped manifest'],
  [/^apps\/extension\/scripts\/(check-manifest|build)\.mjs$/, 'extension build origin stamping and manifest policy check'],
  [/^apps\/extension\/src\/(ludy-address|state|signin|connected)\.ts$/, 'extension origin validation, token origin lock, and PKCE sign-in trust boundary'],
  [/^apps\/extension\/test\/manifest-policy\.test\.ts$/, 'extension manifest permission policy tests'],
  [/^apps\/app\/src\/lib\/extension-connect\.ts$/, 'extension and desktop connect redirect allow-list'],
  [/^apps\/desktop\/src\/(main|token-store|updater|update-feed|authenticode|codesign|loopback|exchange|config|shell|server-api|smoke|pkce|prefs|redact|connect-url|session-check|squirrel)\.ts$/, 'desktop credential, config, and update trust boundary'],
  [/^apps\/desktop\/src\/capture\/(preload\.cjs|ui-bundle\.ts|session-handlers\.ts|recording-store\.ts|recording-sweep\.ts)$/, 'desktop capture preload, session permission, store/sweep, and local UI trust boundary'],
  [/^apps\/desktop\/native\/ludy-wasapi-loopback\.cpp$/, 'desktop native Win32 WASAPI loopback helper'],
  [/^apps\/desktop\/native\/ludy-coreaudio-tap\.mm$/, 'desktop native macOS Core Audio process tap helper'],
  [/^apps\/desktop\/entitlements\/darwin[^/]*\.plist$/, 'desktop macOS Hardened Runtime entitlements'],
  [/^apps\/desktop\/scripts\/(package|package-mac|signing|macos-signing|build|fuses|build-native|build-native-mac|smoke-windows)\.mjs$/, 'desktop build and installer packaging'],
  // Schema: every migration change (G6 lists GRANT/POLICY/DEFINER/ROLE; any SQL can drop a trigger or
  // replace a function, so all of them count).
  [/^supabase\/migrations\//, 'migration'],
  // The SQL `migrate` runs in place of a migration in a shared database (#2284): as much a change to the schema as the migration.
  [/^supabase\/shared-variants\//, 'shared-database migration variant'],
  // SQL tests and legal documents.
  [/(^|\/)_[^/]*\.test\.sql$/, 'SQL invariant test'],
  [/^LICENSE$/, 'license'],
  [/^CLA\.md$/, 'contributor agreement'],
  [/(^|\/)agent-autonomy\.md$/, 'agent autonomy table'],
];

/**
 * Classify changed paths.
 * @param {string[]} paths changed paths (renames give both the old and the new path).
 * @returns {Array<{ path: string, reason: string }>} the protected paths, in input order.
 */
export function classify(paths) {
  const hits = [];
  for (const path of paths) {
    const rule = PROTECTED_PATHS.find(([re]) => re.test(path));
    if (rule) hits.push({ path, reason: rule[1] });
  }
  return hits;
}

/** Parse `git diff --name-status -z` output: NUL-separated status, then one path (two for renames and copies). */
export function parseNameStatusZ(out) {
  const fields = out.split('\0');
  const paths = [];
  for (let i = 0; i < fields.length; ) {
    const status = fields[i++];
    if (!status) continue;
    // Renames and copies list old and new path; both count, so a rename out of a protected path is caught.
    const count = /^[RC]/.test(status) ? 2 : 1;
    for (let n = 0; n < count && i < fields.length; n++) paths.push(fields[i++]);
  }
  return paths;
}

function main(argv) {
  const [base, head] = argv;
  if (!base || !head) {
    console.error('usage: node tools/ci/protected-paths.mjs <base-sha> <head-sha>');
    process.exit(2);
  }
  const out = execFileSync('git', ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--name-status', '-z', '-M', `${base}...${head}`], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const hits = classify(parseNameStatusZ(out));
  const isProtected = hits.length > 0;

  console.log(isProtected ? `Protected paths changed (${hits.length}):` : 'No protected paths changed.');
  for (const h of hits) console.log(`  ${h.path}  (${h.reason})`);

  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `protected=${isProtected}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = hits.map((h) => `| \`${h.path.replace(/[`|]/g, '?')}\` | ${h.reason} |`).join('\n');
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      isProtected
        ? `### Protected paths changed\n\n| File | Why |\n| --- | --- |\n${rows}\n\n`
        : '### No protected paths changed\n\nThe invariant suite and the security review are not required for this PR.\n\n',
    );
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main(process.argv.slice(2));
