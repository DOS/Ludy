// Kernel error codes the SPA words in every locale (issue #215). The kernel's sources are read as text: a new code,
// or a new rate limit rule, fails here until it gets SPA messages or is named below as one the SPA never shows.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { translatorFor } from '../src/i18n/runtime.ts';
import { KERNEL_ERROR_CODES, KERNEL_ERROR_RULES, kernelErrorMessage } from '../src/lib/kernel-errors.ts';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

// Codes the SPA never receives, so it keeps the kernel's message for them.
const NOT_SHOWN: Record<string, string> = {
  // The conversation merge (#3139) is a system command: the worker folds a thread split by an early reply and no screen sends it.
  CONVERSATION_MERGE_INCOMPLETE: 'conversation merge',
  CONVERSATION_MERGE_INVALID: 'conversation merge',
  // The ads draft an AI app saves over MCP (#3861) is a new draft only: the refusal answers a connected app, and no screen sends that command.
  ADS_DRAFT_AI_NEW_ONLY: 'mcp ads draft',
  // The automated Boost (W6, #6511): slice 1 has no screen that sends its commands (the sweep runs ads.autoboost.run_one as the system, the card that turns the rule on is slice 2, #6539, which
  // words these codes), so they keep the kernel's own text.
  ADS_AUTOBOOST_ACCOUNT_NOT_READY: 'ads autoboost',
  ADS_AUTOBOOST_ACCOUNT_OFF: 'ads autoboost',
  ADS_AUTOBOOST_BLOCKED: 'ads autoboost',
  ADS_AUTOBOOST_CAP_BELOW_BOOST: 'ads autoboost',
  ADS_AUTOBOOST_CHANGED: 'ads autoboost',
  ADS_AUTOBOOST_CURRENCY: 'ads autoboost',
  ADS_AUTOBOOST_DAILY_DECIMALS: 'ads autoboost',
  ADS_AUTOBOOST_NOT_FOUND: 'ads autoboost',
  ADS_AUTOBOOST_OFF: 'ads autoboost',
  ADS_AUTOBOOST_PAGE_NEEDED: 'ads autoboost',
  ADS_AUTOBOOST_UNCHANGED: 'ads autoboost',
  // The check against the firm's MISA catalogue (#4112): the worker's record of a check, which no screen sends.
  MISA_AMIS_MATCH_INVALID: 'misa amis match record',
  // Browsing the items of a MISA catalogue (#4153): the worker's record of a list, which no screen sends.
  MISA_AMIS_ITEM_LOOKUP_INVALID: 'misa amis item lookup record',
  // Live notes pieces (#3109, ADR-0052 L4a): sent by the recorder's sender in the background, which stops quietly on any of them; the recording and its upload go on and no screen shows them.
  CONSENT_MISSING: 'meetings live notes',
  LIVE_CLOSED: 'meetings live notes',
  LIVE_NOTES_NOT_ENABLED: 'meetings live notes',
  // The meeting bot's start (#6080, ADR-0052 L4b-2): no screen sends meetings.bot.start yet (the start button is a later slice and words its own refusals), so the codes keep the kernel's own text.
  BOT_OFF: 'meetings bot start',
  BOT_PLATFORM_UNSUPPORTED: 'meetings bot start',
  // The meeting bot's audio pieces (#6081, ADR-0052 L4b-3): sent by the bot container, never by a screen, so the code keeps the kernel's own text.
  BOT_NOTICE_PENDING: 'meetings bot chunk',
  // The live pane (#3110) words what it needs itself (its states and the budget and kill switch lines), so the codes of its commands stay the kernel's own text.
  LIVE_NO_AUDIO: 'meetings live notes',
  LIVE_NOTES_ALREADY_COPIED: 'meetings live notes',
  LIVE_NOTES_NOT_FOUND: 'meetings live notes',
  LIVE_NOTES_NOT_READY: 'meetings live notes',
  LIVE_OTHER_RUNNING: 'meetings live notes',
  LIVE_RESULT_INVALID: 'meetings live notes',
  LIVE_RUNNING: 'meetings live notes',
  // The chapters card (#3844) words the refusals of its own editor itself (the anchor and the repeated second, beside the title ones it maps by code), so these stay the kernel's own text elsewhere.
  CHAPTER_NOT_ANCHORED: 'meetings chapters',
  CHAPTER_DUPLICATE_SECOND: 'meetings chapters',
  CHAPTERS_ALREADY_COPIED: 'meetings chapters',
  CHAPTERS_STALE: 'meetings chapters',
  DRAFT_CHAPTERS_EXIST: 'meetings chapters',
  // The tracked words (#4818) are worded by their editor itself (a word already tracked, the limit, a word removed meanwhile).
  TRACKER_TERM_TAKEN: 'meetings trackers',
  TRACKER_MAX: 'meetings trackers',
  TRACKER_TERM_NOT_FOUND: 'meetings trackers',
  // The highlights (#4819) word the two refusals a person can cause themselves on the transcript (the limit and a line that is not published), and a mark that was removed meanwhile is the kernel's own text.
  HIGHLIGHT_LIMIT: 'meetings highlights',
  HIGHLIGHT_NOT_ANCHORED: 'meetings highlights',
  HIGHLIGHT_NOT_FOUND: 'meetings highlights',
  // The labels (#4955) word the refusals a person can cause themselves when typing a label (a text that cannot be one, the limit of five), and a label removed meanwhile.
  MEETING_LABEL_INVALID: 'meetings labels',
  MEETING_LABEL_LIMIT: 'meetings labels',
  MEETING_LABEL_NOT_FOUND: 'meetings labels',
  // AI agents: codes only the worker and agent runs get; the agents screens (issue #258) word the others.
  AGENT_PROGRAM_MISSING: 'agents',
  AGENT_RUN_NOT_LIVE: 'agents',
  AGENT_FORBIDDEN: 'agents',
  AGENT_CONTEXT_WORKER_ONLY: 'agents',
  AGENT_NO_POSITION: 'agents',
  AGENT_TASK_FIELD: 'agents',
  AGENT_TASK_CLOSED: 'agents',
  AGENT_TASK_KIND: 'agents',
  AGENT_DELEGATION_SUBTREE: 'agents',
  AGENT_ESCALATION_TARGET: 'agents',
  NOT_PROPOSABLE: 'agents',
  PROPOSAL_NOT_TASK: 'agents',
  AGENT_NOT_ELIGIBLE: 'agents',
  KILL_SWITCH_ON: 'agents',
  BUDGET_EXHAUSTED: 'agents',
  LEASE_LOST: 'agents',
  TASK_CLOSED: 'agents',
  OUTSIDE_SUBTREE: 'agents',
  DEPTH_LIMIT: 'agents',
  // System-started daily member-Vy runs (#5073): internal worker-only command, never called from the SPA.
  TENANT_NOT_ACTIVE: 'worker',
  BRIEF_LINES_NOT_ELIGIBLE: 'worker',
  BRIEF_SOURCE_STALE: 'worker',
  // The operator's org-purge command (#1024) runs in the worker's container, never from a browser.
  ORG_PURGE_REFUSED: 'operator',
  ORG_PURGE_BLOB_FAILED: 'operator',
  // The worker's bring-in of posts published outside Crove (#1054): its system commands alone raise it.
  EXTERNAL_POST_NOT_FOUND: 'worker',
  // The revoke at the platform of a closed ads connection's token (#2296, W2-1): the sweep's system commands alone raise these.
  ADS_REVOKE_NOT_FOUND: 'worker',
  ADS_REVOKE_STALE: 'worker',
  // Managing a running ad (W4, #3835): a resume, a raise and an extension run only from an approved proposal (the commands refuse a direct call). The screen asks through
  // ads.requestChange, which makes the proposal, so a person never receives it.
  ADS_ONLY_APPROVED: 'ads manage',
  CHANNEL_NOT_ORPHAN: 'worker',
  // A bank feed's batch (ADR-0039, #2044): finance.bank.ingest is a system command the feed job runs.
  // MISA AMIS's callback (#3903): answered to MISA's own sender on a public route, never to a screen.
  CALLBACK_UNAVAILABLE: 'misa amis callback',
  BANK_FEED_INVALID: 'worker',
  // Year archive period consistency check (#922, #1404): only the background archive worker calls finance.archive.source/record.
  ARCHIVE_PERIOD_MISMATCH: 'worker',
  // A late sync's page (#2044 part 2b): only the worker's record_pull raises it.
  BANK_FEED_CURSOR_MOVED: 'worker',
  // The tax portal sync (#325): a download already made for the synced list; fetchXml skips it, the SPA never gets it.
  PORTAL_CALL_DONE: 'portal sync',
  // Home's cross-app rules (Vy plan C4, kernel.today): a line's signals read answered outside its contract. kernel.today catches it and counts it in `failed`; the SPA never gets it.
  SIGNAL_CONTRACT_BROKEN: 'home signals',
  // The MCP endpoint (ADR-0051, #2975) answers programs: a grant no longer in good standing is a 401 to the client, never a message in the app.
  MCP_GRANT_INVALID: 'mcp endpoint',
  // The inbound mail endpoint answers the mail relay, not a browser.
  EMPTY_MESSAGE: 'inbound mail',
  UNKNOWN_RECIPIENT: 'inbound mail',
  LEGACY_RECIPIENT_HEADER: 'inbound mail',
  UNREADABLE_MESSAGE: 'inbound mail',
  INBOUND_BLOB_MISMATCH: 'inbound mail',
  // Bounce reports to a mail's Return-Path (#539), dropped by the worker.
  UNREADABLE_BOUNCE: 'inbound mail',
  UNKNOWN_BOUNCE: 'inbound mail',
  BOUNCE_MISMATCH: 'inbound mail',
  // The invalidation stream (issue #69): the stream client (lib/stream.ts) handles these silently, backs off and
  // keeps polling; nothing is shown to the user. METHOD_NOT_ALLOWED answers a HEAD on /api/stream, never sent by the SPA.
  STREAM_BUSY: 'stream',
  STREAM_TICKET_INVALID: 'stream',
  STREAM_UNAVAILABLE: 'stream',
  METHOD_NOT_ALLOWED: 'stream',
  // A bug in the caller or the worker, never a user's mistake: the kernel's message is enough for a bug report.
  COMMAND_NOT_FOUND: 'bug',
  QUERY_NOT_FOUND: 'bug',
  STREAM_ONLY: 'bug',
  SENSITIVE_ONLY: 'bug',
  NOT_STREAMED: 'bug',
  INVALID_STORAGE_KEY: 'bug',
  INVALID_GENERATION: 'bug',
  IDEMPOTENCY_UNSUPPORTED: 'bug',
  // eSign worker (#3323, #3554): system-only seal and CA worker commands/queries.
  SIGN_INVALID_SEALED_FILE: 'sign worker',
  SIGN_INVALID_CERTIFICATE_FILE: 'sign worker',
  SIGN_CA_CONNECTION_DISABLED: 'sign worker',
  SIGN_CA_CONNECTION_OWNER_LEFT: 'sign worker',
  SIGN_CA_INVALID_PADES_FILE: 'sign worker',
  SIGN_CA_REQUEST_NOT_FOUND: 'sign worker',
  // External /api/v1/sign/envelopes/from-template REST API validation (#4441, #4510).
  SIGN_TEXT_DEFAULT_TOO_LONG: 'sign api',
  // A restore re-recording an export that is not the org's newest one (#1726): only the worker's restore receives it.
  EXPORT_REBIND_MISMATCH: 'bug',
  // An export record racing another of the org (#1867): the worker records again.
  EXPORT_RECORD_STALE: 'bug',
  // Bulk intake (#314): only the worker records an opened archive.
  NOT_ARCHIVE: 'bug',
  // AI Meeting Notes (#2576): the video of a meeting that has none (the page asks only when the meeting says it has one). The other media codes now have messages (#2703).
  VIDEO_NOT_FOUND: 'meetings',
  STAGED_UPLOAD_REQUIRED: 'meetings',
  // A playback stream whose file changed under it (#2579): the player's request fails and the page reloads the meeting.
  MEDIA_REPLACED: 'meetings',
  // The public minutes link (#4822): POST /api/minutes/view answers 404 for a token that is wrong, revoked or expired; the viewer page reads that as its own "link not valid" state, in its own words, and shows no kernel error.
  MINUTES_LINK_INVALID: 'public minutes viewer',
  // Email worker internal wrap-key/token checks and unauthenticated hosted signup/unsubscribe failures (#542, #6327).
  INVALID_WRAP_KEY: 'email worker',
  OPT_IN_SUPERSEDED: 'email worker',
  SIGNUP_CHECK_FAILED: 'public email signup',
  SIGNUP_FORM_VERSION_CHANGED: 'public email signup',
  PREFS_VERSION_CHANGED: 'public email unsubscribe',
};

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (name === 'node_modules' || name === 'test' || name === 'dist') continue;
    if (statSync(path).isDirectory()) out.push(...sources(path));
    else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) out.push(path);
  }
  return out;
}

const KERNEL_SOURCES = [
  ...['packages', 'modules'].flatMap((group) =>
    readdirSync(join(ROOT, group))
      .map((name) => join(ROOT, group, name, 'src'))
      .filter((dir) => statSync(dir, { throwIfNoEntry: false })?.isDirectory()),
  ),
  join(ROOT, 'apps', 'kernel', 'src'),
]
  .flatMap(sources)
  .map((path) => ({ path, text: readFileSync(path, 'utf8') }));

// Every code the kernel can answer with: DomainError and ORPCError codes, the JSON refusals of the HTTP edge, and the
// agent refusals the database raises by name.
function kernelCodes(): Set<string> {
  const codes = new Set<string>();
  for (const { text } of KERNEL_SOURCES) {
    for (const m of text.matchAll(/\b(?:DomainError|ORPCError)\(\s*'([A-Z][A-Z0-9_]+)'/g)) codes.add(m[1] as string);
    for (const m of text.matchAll(/c\.json\(\s*\{\s*code:\s*'([A-Z][A-Z0-9_]+)'/g)) codes.add(m[1] as string);
    const agentRefusals = /AGENT_REFUSALS = new Set\(\[([^\]]*)\]/.exec(text)?.[1];
    for (const m of agentRefusals?.matchAll(/'([A-Z][A-Z0-9_]+)'/g) ?? []) codes.add(m[1] as string);
  }
  return codes;
}

// The `details.rule` values of the kernel's rate limit refusals, in the sources that raise them.
function kernelRules(): Set<string> {
  const rules = new Set<string>();
  for (const { text } of KERNEL_SOURCES.filter((source) => /'(?:INVITE_)?RATE_LIMITED'/.test(source.text))) {
    for (const m of text.matchAll(/\brule(?:\s*===\s*|:\s*)'([a-z][a-z0-9]*_[a-z0-9_]+)'/g)) rules.add(m[1] as string);
    const inviteRules = /RATE_LIMIT_MESSAGES: Record<string, string> = \{([^}]*)\}/.exec(text)?.[1];
    for (const m of inviteRules?.matchAll(/^\s*([a-z][a-z0-9_]+):/gm) ?? []) rules.add(m[1] as string);
  }
  return rules;
}

describe('kernel error codes', () => {
  it('reads codes from the kernel sources', () => {
    const codes = kernelCodes();
    // A sanity check of the scan itself: well-known codes from each kind of source.
    for (const code of ['FORBIDDEN', 'STEP_UP_REQUIRED', 'INVITE_EMAIL_MISMATCH', 'ALREADY_REVERSED', 'UPLOAD_BUSY', 'AUTH_UNAVAILABLE', 'KILL_SWITCH_ON']) {
      expect(codes, code).toContain(code);
    }
  });

  it('words every code the kernel raises, or names it as one the SPA never shows', () => {
    const listed = new Set<string>([...KERNEL_ERROR_CODES, ...Object.keys(NOT_SHOWN)]);
    expect([...kernelCodes()].filter((code) => !listed.has(code)).sort()).toEqual([]);
  });

  it('keeps no stale entries', () => {
    const codes = kernelCodes();
    // oRPC answers these itself (input validation, an unexpected failure); they appear in no kernel source.
    const library = new Set(['BAD_REQUEST', 'INTERNAL_SERVER_ERROR']);
    expect(KERNEL_ERROR_CODES.filter((code) => !codes.has(code) && !library.has(code))).toEqual([]);
    expect(Object.keys(NOT_SHOWN).filter((code) => !codes.has(code))).toEqual([]);
    expect(KERNEL_ERROR_CODES.filter((code) => code in NOT_SHOWN)).toEqual([]);
  });

  it('has a Vietnamese and an English message for every code and rule', () => {
    for (const code of KERNEL_ERROR_CODES) {
      expect(vi.kernelErrors.codes[code], `vi ${code}`).toBeTruthy();
      expect(en.kernelErrors.codes[code], `en ${code}`).toBeTruthy();
    }
    for (const rule of Object.keys(KERNEL_ERROR_RULES) as Array<keyof typeof KERNEL_ERROR_RULES>) {
      expect(vi.kernelErrors.rules[rule], `vi ${rule}`).toBeTruthy();
      expect(en.kernelErrors.rules[rule], `en ${rule}`).toBeTruthy();
    }
    expect(Object.keys(vi.kernelErrors.codes).sort()).toEqual([...KERNEL_ERROR_CODES].sort());
    expect(Object.keys(vi.kernelErrors.rules).sort()).toEqual(Object.keys(KERNEL_ERROR_RULES).sort());
  });

  it('words every rate limit rule the kernel sends', () => {
    expect(kernelRules()).toContain('org_create_busy');
    expect(kernelRules()).toContain('invite_recipient_per_day');
    expect([...kernelRules()].filter((rule) => !Object.hasOwn(KERNEL_ERROR_RULES, rule)).sort()).toEqual([]);
  });

  it('uses localized Vietnamese messages instead of options.server for Slice 6c and 6d sign error codes', () => {
    const tVi = translatorFor('vi');
    const slice6Codes = [
      'SIGN_PRIMARY_DOC_CHANGED',
      'SIGN_CONFIDENTIAL_DEPOSIT_FORBIDDEN',
      'SIGN_CONFIDENTIAL_POST_SEAL_FORBIDDEN',
      'SIGN_DEPOSIT_CURRENCY_MISMATCH',
      'SIGN_DEPOSIT_EMVCO_INVALID',
      'SIGN_DEPOSIT_FROZEN',
      'SIGN_DEPOSIT_INVALID_AMOUNT',
      'SIGN_DEPOSIT_INVALID_FORMULA_FIELD',
      'SIGN_DEPOSIT_MEMO_CONFLICT',
      'SIGN_DEPOSIT_PROFILE_CHANGED',
      'SIGN_DEPOSIT_PROFILE_INCOMPLETE',
      'SIGN_DEPOSIT_PROFILE_NOT_FOUND',
      'SIGN_DEPOSIT_PROFILE_REQUIRED',
      'SIGN_DEPOSIT_QR_FILE_INVALID',
      'SIGN_INVALID_BANK_ACCOUNT',
      'SIGN_INVALID_BANK_CODE',
    ] as const;

    for (const code of slice6Codes) {
      const msg = kernelErrorMessage(code, null, tVi, { server: `Raw English error for ${code}` });
      expect(msg).toBe(vi.kernelErrors.codes[code]);
      expect(msg).not.toContain('Raw English error');
    }
    expect(kernelErrorMessage('TRANSCRIPT_CORRECTION_HAS_PERSONAL_DATA', null, tVi, { server: 'Corrected text cannot add new personal data' })).toBe(
      vi.kernelErrors.codes.TRANSCRIPT_CORRECTION_HAS_PERSONAL_DATA,
    );
  });
});
