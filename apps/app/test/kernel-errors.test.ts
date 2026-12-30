// Kernel error codes the SPA words in every locale (issue #215). The kernel's sources are read as text: a new code,
// or a new rate limit rule, fails here until it gets SPA messages or is named below as one the SPA never shows.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { translatorFor } from '../src/i18n/runtime.ts';
import { describeError } from '../src/lib/errors.ts';
import { KERNEL_ERROR_CODES, KERNEL_ERROR_RULES, kernelErrorMessage } from '../src/lib/kernel-errors.ts';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

// Codes the SPA never receives, so it keeps the kernel's message for them.
const NOT_SHOWN: Record<string, string> = {
  // The refusal of a Vy invite draft on an HR contract or meeting minutes envelope (#8552): the screens that ask for one
  // (the Vy invite composer, the expiring links panel) show the confidential note `sign.expiringLinks.confidentialNote`
  // for this code instead of an error text.
  SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN: 'sign Vy invite draft confidential note',
  // The conversation merge (#3139) is a system command: the worker folds a thread split by an early reply and no screen sends it.
  CONVERSATION_MERGE_INCOMPLETE: 'conversation merge',
  CONVERSATION_MERGE_INVALID: 'conversation merge',
  // Projects automation recursion depth guard (#6621) runs inside background system dispatch, never called by SPA screens.
  PROJECT_AUTOMATION_DEPTH_EXCEEDED: 'projects automation',
  // Accounting Partner Connect Slice 1 (#11699, ADR-0070): backend-only slice; Settings -> Accounting Partner UI (Slice 3) will word this code.
  PARTNER_GRANT_NOT_FOUND: 'accounting partner connect slice 1',
  // Messenger Incoming Webhook public HTTP ingress (#11757): external callers only, never returned to SPA screens.
  INVALID_PAYLOAD: 'messenger incoming webhook http ingress',
  UNAUTHORIZED: 'messenger incoming webhook http ingress',
  // Public website live chat widget HTTP edge (#12307): external widget callers only, never returned to SPA screens.
  ORIGIN_NOT_ALLOWED: 'public web chat widget CORS gate',
  WEB_CHAT_SESSION_FULL: 'public web chat widget session message cap',
  // Public gift card balance viewer HTTP edge (#12629): /api/gift-card/view answers public viewers; SPA renders its own invalid-link state.
  GIFT_CARD_LINK_INVALID: 'public gift card balance viewer',
  // Accounting Partner Connect Slice 2 (#11760, ADR-0070): /partner/v1/* answers external accounting partner software, never the SPA.
  AMOUNT_MISMATCH: 'accounting partner api v1',
  BANK_ACCOUNT_MISMATCH: 'accounting partner api v1',
  CURRENCY_MISMATCH: 'accounting partner api v1',
  DOCUMENT_REQUEST_CONFLICT: 'accounting partner api v1',
  INVALID_AMOUNT: 'accounting partner api v1',
  ORG_NOT_FOUND: 'accounting partner api v1',
  PARTNER_GRANT_INVALID: 'accounting partner api v1',
  VOUCHER_DATE_OUT_OF_WINDOW: 'accounting partner api v1',
  VOUCHER_TYPE_MISMATCH: 'accounting partner api v1',
  // External OIDC org sync (#8036, ADR-0068): internal sync/webhook guard, never called directly by SPA screens.
  EXTERNAL_LINK_NOT_FOUND: 'external org sync',
  // User-actor guard on finance intake commands (#7989): SPA callers always authenticate as user actors; only system/agent actors hit this guard.
  USER_ACTOR_REQUIRED: 'finance intake user actor guard',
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
  // Only the sweep (the system) sends ads.autoboost.prepare_approval, so no screen words this refusal.
  ADS_AUTOBOOST_NOT_WAITING: 'ads autoboost',
  ADS_AUTOBOOST_OFF: 'ads autoboost',
  ADS_AUTOBOOST_PAGE_NEEDED: 'ads autoboost',
  ADS_AUTOBOOST_UNCHANGED: 'ads autoboost',
  // The revision of its own sent-back Social draft or Email campaign draft that an AI app makes over MCP (#6510, #6590): the refusals answer a connected app, and no screen sends that command.
  DRAFT_NOT_REVISABLE: 'mcp draft revise',
  DRAFT_NOT_SENT_BACK: 'mcp draft revise',
  CHANNEL_REPEATED: 'mcp social draft revise',
  NOTHING_TO_REVISE: 'mcp draft revise',
  // The edit of a deal that an AI app made over MCP (#6624): the refusal answers a connected app, and no screen sends that command (DEAL_CLOSED has its own screen text).
  DEAL_NOT_EDITABLE: 'mcp deal update',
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
  BOT_PIECE_BEFORE_NOTICE: 'meetings bot chunk',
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
  // The highlights (#4819) word the two refusals a person can cause themselves on the transcript (the limit and a line that is not published).
  HIGHLIGHT_LIMIT: 'meetings highlights',
  HIGHLIGHT_NOT_ANCHORED: 'meetings highlights',
  // The labels (#4955) word the refusals a person can cause themselves when typing a label (a text that cannot be one, the limit of five), and a label removed meanwhile.
  MEETING_LABEL_INVALID: 'meetings labels',
  MEETING_LABEL_LIMIT: 'meetings labels',
  MEETING_LABEL_NOT_FOUND: 'meetings labels',
  // Ly Finance read-only tool dispatcher (Wave 67a, #7913): internal LLM tool-loop refusals, never returned directly to SPA screens.
  LY_TOOL_NOT_ALLOWED: 'ly ops tools',
  LY_TOOL_INVALID_INPUT: 'ly ops tools',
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
  // System-started daily member-Vy runs (#5073, #13488): internal worker-only commands, never called from the SPA.
  TENANT_NOT_ACTIVE: 'worker',
  BRIEF_LINES_NOT_ELIGIBLE: 'worker',
  BRIEF_SOURCE_STALE: 'worker',
  SOURCE_RESULT_GONE: 'worker',
  // The operator's org-purge command (#1024, #13566) runs in the worker's container, never from a browser.
  ORG_PURGE_REFUSED: 'operator',
  ORG_PURGE_BLOB_FAILED: 'operator',
  ORG_PURGE_MAIL_PROVISIONING_FAILED: 'operator',
  // CRM batch enrichment sweep (#9546): only system scheduled starts check whether the org schedule is due.
  ENRICHMENT_SCHEDULE_NOT_DUE: 'crm batch enrichment sweep',
  // Auto-opening a first-stage deal from a Meta Lead Ads submission (#8175): background system command, never called by SPA screens.
  ORG_CREATOR_MISSING: 'meta lead ads deal creation',
  // The worker's bring-in of posts published outside Crove (#1054): its system commands alone raise it.
  EXTERNAL_POST_NOT_FOUND: 'worker',
  // The revoke at the platform of a closed ads connection's token (#2296, W2-1): the sweep's system commands alone raise these.
  ADS_INVOICES_INVALID: 'worker',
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
  SIGN_CA_CONNECTION_OWNER_LEFT: 'sign worker',
  SIGN_CA_INVALID_PADES_FILE: 'sign worker',
  SIGN_CA_REQUEST_NOT_FOUND: 'sign worker',
  SIGN_ANCHOR_UNSAFE_URL: 'sign worker',
  SIGN_ANCHOR_INVALID_TIMESTAMP: 'sign worker',
  SIGN_ANCHOR_INVALID_PROOF: 'sign worker',
  // External /api/v1/sign/envelopes/from-template REST API validation (#4441, #4510).
  SIGN_TEXT_DEFAULT_TOO_LONG: 'sign api',
  // A restore re-recording an export that is not the org's newest one (#1726): only the worker's restore receives it.
  EXPORT_REBIND_MISMATCH: 'bug',
  // An export record racing another of the org (#1867): the worker records again.
  EXPORT_RECORD_STALE: 'bug',
  // Bulk intake (#314): only the worker records an opened archive.
  NOT_ARCHIVE: 'bug',
  // AI Meeting Notes (#2576): staged upload refusal stays internal; media and video codes now have localized messages (#6544).
  STAGED_UPLOAD_REQUIRED: 'meetings',
  // Reading a .docx or .pdf transcript (#7688): the upload route answers these codes and the transcript screen words each one in its own text (transcriptProblem), never through the shared catalog.
  TRANSCRIPT_EXTRACT_NO_FILE: 'meetings transcript screen',
  TRANSCRIPT_EXTRACT_TOO_LARGE: 'meetings transcript screen',
  TRANSCRIPT_EXTRACT_MACRO_OR_OLD: 'meetings transcript screen',
  TRANSCRIPT_EXTRACT_UNSUPPORTED: 'meetings transcript screen',
  TRANSCRIPT_EXTRACT_NOT_FOUND: 'meetings transcript screen',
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
  // Unauthenticated public bio image concurrency saturation (#8199): answered directly on /b/:slug/img/:file with 503 + Retry-After, never shown in the SPA.
  BUSY: 'public bio image',
  // System/MCP-only staging refusals for event-driven Dy action bundles (#9313): never raised by SPA screens.
  BUNDLE_STAGE_CONFLICT: 'crm dy bundle stage',
  CONVERSATION_REQUIRED: 'crm dy bundle stage',
  PARTY_MISMATCH: 'crm dy bundle stage',
  // System/worker-only staging refusals for campaign reply suppression proposals (#9834): never raised by SPA screens.
  ALREADY_SUPPRESSED: 'email campaign reply suppression stage',
  PROPOSAL_ALREADY_EXISTS: 'email campaign reply suppression stage',
  // Public BYO social listening webhook edge validation (#9894): answered on POST /api/social/listening/webhook/:hookKey, never shown in the SPA.
  WEBHOOK_MALFORMED: 'public social listening webhook',
  // Paired HR kiosk HTTP edge refusals (#10095): answered on POST /api/hr/kiosk/*, never shown in the authenticated SPA.
  HR_KIOSK_BATCH_TOO_LARGE: 'paired hr kiosk http edge',
  HR_KIOSK_PAYLOAD_TOO_LARGE: 'paired hr kiosk http edge',
  HR_KIOSK_PIN_DISABLED: 'paired hr kiosk http edge',
  HR_KIOSK_PIN_INVALID: 'paired hr kiosk http edge',
  HR_KIOSK_PIN_LOCKED: 'paired hr kiosk http edge',
  HR_KIOSK_QR_DISABLED: 'paired hr kiosk http edge',
  HR_KIOSK_QUERY_TOKEN_FORBIDDEN: 'paired hr kiosk http edge',
  // External Email API v1 edge refusals (#10368, #10369, #11819): answered on /api/v1/email/* to API key callers, never shown in the authenticated SPA.
  BATCH_SIZE_INVALID: 'external email api v1',
  CONSENT_ATTESTATION_REQUIRED: 'external email api v1',
  EMAIL_QUERY_TOKEN_FORBIDDEN: 'external email api v1',
  EMAIL_TEMPLATE_INVALID: 'external email api v1',
  EMAIL_TEMPLATE_NOT_PUBLISHED: 'external email api v1',
  IDEMPOTENCY_KEY_INVALID: 'external email api v1',
  IDEMPOTENCY_KEY_REQUIRED: 'external email api v1',
  INVALID_SEND_AT: 'external email api v1',
  MESSAGE_NOT_CANCELLABLE: 'external email api v1',
  RAW_HTML_FORBIDDEN: 'external email api v1',
  SENDER_DOMAIN_REQUIRED: 'external email api v1',
  UNSAFE_URL: 'external email api v1',
  // External Social API v1 edge refusals (#13453): answered on /api/v1/social/* to API key callers, never shown in the authenticated SPA.
  COVER_NEEDS_VIDEO: 'external social api v1',
  IDEMPOTENCY_KEY_MISMATCH: 'external social api v1',
  SOCIAL_QUERY_TOKEN_FORBIDDEN: 'external social api v1',
  // 2-Way Sales Rep Mailbox Sync & Ludy Mail connector internal refusals (#13111, #13414, #13942): raised only inside background worker sync/send/revoke or low-level IMAP/SMTP connector guards, never returned to the SPA.
  CREDENTIAL_BROKER_UNAVAILABLE: 'rep mailbox worker',
  CREDENTIAL_REQUIRED: 'rep mailbox connect contract',
  MAIL_EXTRACT_TRANSIENT: 'ludy mail worker sync',
  MAILBOX_APPEND_REFUSED: 'ludy mail connector',
  MAILBOX_AUTH_FAILED: 'ludy mail connector',
  MAILBOX_CONNECTION_CLOSED: 'ludy mail connector',
  MAILBOX_HOST_BLOCKED: 'rep mailbox adapter egress',
  MAILBOX_PORT_BLOCKED: 'ludy mail connector egress',
  MAILBOX_PROTOCOL_INVALID: 'ludy mail connector',
  MAILBOX_PROTOCOL_OVERFLOW: 'ludy mail connector',
  MAILBOX_REVOKE_RETRY: 'rep mailbox worker revoke',
  MAILBOX_SEND_FAILED: 'rep mailbox adapter send',
  MAILBOX_SEND_INVALID: 'ludy mail connector',
  MAILBOX_SEND_UNKNOWN: 'rep mailbox adapter send',
  MAILBOX_SENT_FOLDER_MISSING: 'ludy mail connector',
  MAILBOX_SYNC_FAILED: 'rep mailbox adapter sync',
  MAILBOX_URL_INVALID: 'rep mailbox adapter egress',
  OAUTH_EXPIRED: 'rep mailbox worker token refresh',
  OAUTH_REFRESH_FAILED: 'rep mailbox worker token refresh',
  SANDBOX_ONLY: 'rep mailbox sandbox adapter',
  // Ludy Mail Phase 2 (#13566): system-only durable claim-release guard, never returned to the SPA.
  HOSTED_MAILBOX_REVOKE_INCOMPLETE: 'hosted domain claim release worker',
  // Ludy Flows Slice 1b (#13408): internal system-actor record readability and legal-entity scope refusal caught inside flow dispatch, never returned to the SPA.
  RECORD_UNREADABLE: 'automation flows worker',
  // Dy CSKH hot leads (#13721): raised by `crm.dy_cskh.triage_save` on inboundHash mismatch and caught inside `triageConversationForInbox` (mapped to `persisted: false`), never returned to the SPA.
  CONVERSATION_TRIAGE_STALE: 'dy cskh triage save',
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
    for (const m of text.matchAll(/\bexport const (MEDIA_[A-Z0-9_]+) = '([A-Z][A-Z0-9_]+)'/g)) {
      if (m[1] === m[2]) codes.add(m[2] as string);
    }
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
    // oRPC answers these itself (input validation, an unexpected failure), or the async MISA catalog worker records
    // them in sync_error_code rather than throwing DomainError directly; they appear in no DomainError scan.
    const library = new Set([
      'BAD_REQUEST',
      'INTERNAL_SERVER_ERROR',
      'TT58_BOOK_NOT_APPLICABLE',
      'MISA_CATALOG_FILE_MISSING',
      'MISA_CATALOG_INTEGRITY_ERROR',
      'MISA_CATALOG_PARSE_FAILED',
      'MISA_CATALOG_SYNC_DEAD_LETTER',
      'MISA_CATALOG_TRUNCATED',
      // Wrapped dynamically from PosConnectorError via toPosDomainError in apps/kernel/src/rpc.ts.
      'POS_INVALID_URL',
      'POS_INVALID_SCOPE',
      'POS_INVALID_PERIOD',
      'POS_INSECURE_URL',
      'POS_HOST_NOT_ALLOWED',
      'POS_SSRF_BLOCKED',
      'POS_REDIRECT_BLOCKED',
      'POS_WRITE_METHOD_FORBIDDEN',
      'POS_AUTH_FAILED',
      'POS_REQUEST_TIMEOUT',
      'POS_RESPONSE_TOO_LARGE',
      'POS_REQUEST_REJECTED',
      'POS_UPSTREAM_ERROR',
      'POS_INVALID_RESPONSE',
      'POS_INVALID_MONEY',
      'POS_INVALID_CREDENTIALS',
      'POS_UNSUPPORTED_PLATFORM',
    ]);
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
      'SIGN_SIGNER_HAS_FIELDS',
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

  it('uses localized Vietnamese messages instead of English server text for meetings error codes (#6544)', () => {
    const tVi = translatorFor('vi');
    const meetingsCodes = [
      'ACTION_ITEM_ACCEPTED',
      'ACTION_ITEM_DISMISSED',
      'ACTION_ITEM_NOT_FOUND',
      'ACTION_ITEM_NOT_PUBLISHED',
      'ADHERENCE_BUSY',
      'ADHERENCE_OFF',
      'AGENDA_EVENT_LINKED',
      'AGENDA_MEETING_LINKED',
      'AGENDA_NOT_FOUND',
      'ASK_BUSY',
      'ASK_OFF',
      'ASSIGNEE_BUSY',
      'ASSIGNEE_OFF',
      'BOT_SESSION_NOT_FOUND',
      'BRIEF_BUSY',
      'BRIEF_OFF',
      'CATCH_UP_BUSY',
      'CATCH_UP_NOT_PUBLISHED',
      'CATCH_UP_OFF',
      'CATCH_UP_REDACTED',
      'CHAPTER_ANCHOR_LOST',
      'CHAT_RECAP_BUSY',
      'CHAT_RECAP_EMPTY',
      'CHAT_RECAP_NOT_PUBLISHED',
      'CHAT_RECAP_OFF',
      'CHAT_RECAP_REDACTED',
      'COMMITMENTS_BUSY',
      'CONSENT_METHOD_NOT_ALLOWED',
      'DEAL_LINK_UNAVAILABLE',
      'DECISION_CONFLICT_BUSY',
      'DIGEST_BUSY',
      'DIGEST_OFF',
      'DRAFT_CHANGED',
      'DRAFT_EXISTS',
      'DRAFT_STALE',
      'DRAFT_SUMMARY_EXISTS',
      'GLOSSARY_MAX',
      'GLOSSARY_TERM_NOT_FOUND',
      'GLOSSARY_TERM_TAKEN',
      'HIGHLIGHT_NOT_FOUND',
      'IMPORT_ONLY',
      'INVALID_MEDIA_CONTAINER',
      'INVALID_READER',
      'LABELS_FULL',
      'LABEL_SUGGEST_BUSY',
      'LINK_NOT_FOUND',
      'LINK_TARGET_NOT_FOUND',
      'LIVE_ASSEMBLE_TIMEOUT',
      'LIVE_FIRST_PIECE_MISSING',
      'LIVE_NO_AUDIO',
      'LIVE_NOTES_ALREADY_COPIED',
      'LIVE_NOTES_NOT_FOUND',
      'LIVE_NOTES_NOT_READY',
      'LIVE_NOTES_STALE',
      'LIVE_NO_PIECES',
      'LIVE_OTHER_RUNNING',
      'LIVE_PIECES_CHANGED',
      'LIVE_PIECE_UNREADABLE',
      'LIVE_RESULT_INVALID',
      'LIVE_RUNNING',
      'LIVE_STILL_OPEN',
      'MEDIA_ALREADY_RECORDED',
      'MEDIA_JOINED_IN_USE',
      'MEDIA_JOIN_UNAVAILABLE',
      'MEDIA_PROBE_FAILED',
      'MEDIA_PROBE_UNAVAILABLE',
      'MEDIA_RETENTION_PASSED',
      'MEDIA_TOO_LONG',
      'MEETING_HAS_DEAL',
      'MEETING_HAS_PROJECT',
      'MEETING_NOT_FOUND',
      'MEETING_NO_AUDIO',
      'MEETING_PLACE_TOO_LONG',
      'MEETING_SETTINGS_INVALID',
      'MEETING_TITLE_EMPTY',
      'MEETING_TITLE_TOO_LONG',
      'MINUTES_NOT_PUBLISHED',
      'MINUTES_TEMPLATES_MAX',
      'MINUTES_TEMPLATE_ARCHIVED',
      'MINUTES_TEMPLATE_NAME_TAKEN',
      'MINUTES_TEMPLATE_NOT_FOUND',
      'MINUTES_TEMPLATE_SECTIONS_INVALID',
      'MINUTES_VERSION_INCOMPLETE',
      'MINUTES_VERSION_SEGMENTS_INVALID',
      'MINUTES_VERSION_STALE',
      'MINUTES_VERSION_TEXT_REJECTED',
      'MINUTES_VERSION_TOO_LARGE',
      'NOTES_EMPTY',
      'NOTES_MINUTES_BUSY',
      'NOTES_MINUTES_EMPTY',
      'NOTES_MINUTES_HAS_TRANSCRIPT',
      'NOTES_MINUTES_NO_NOTES',
      'NOTES_MINUTES_OFF',
      'NOTES_MINUTES_PUBLISHED',
      'NOTES_MINUTES_REDACTED',
      'NOTES_MINUTES_RESULT_GONE',
      'NOTES_MINUTES_RESULT_INVALID',
      'NOTES_MINUTES_STALE',
      'NOTES_STALE',
      'NOTES_TOO_LONG',
      'NOTHING_TO_PUBLISH',
      'NO_CLEAN_ITEMS',
      'OPEN_POINTS_BUSY',
      'PAY_PROMISE_BUSY',
      'PROCEDURE_BUSY',
      'PROCEDURE_RESULT_GONE',
      'PROCEDURE_RESULT_INVALID',
      'PROCEDURE_STALE',
      'PROCEDURE_STEP_REFUSED',
      'PROCEDURE_TOO_LONG',
      'PROJECT_LINK_UNAVAILABLE',
      'SERIES_CONFLICT',
      'SERIES_ORDER',
      'SERIES_SELF',
      'SHARE_CHECK_BUSY',
      'SHARE_CHECK_EMPTY',
      'SHARE_CHECK_NOT_PUBLISHED',
      'SHARE_CHECK_OFF',
      'SPEAKER_GUESS_BUSY',
      'SPEAKER_GUESS_NO_TARGETS',
      'SPEAKER_LABEL_GONE',
      'SPEAKER_NAME_INVALID',
      'SPEAKER_NAME_TAKEN',
      'SPEAKER_NAME_UNCHANGED',
      'SUMMARY_ALREADY_COPIED',
      'SUMMARY_BUSY',
      'SUMMARY_OFF',
      'SUMMARY_REQUIRED',
      'SUMMARY_RESULT_INVALID',
      'SUMMARY_RESULT_NOT_FOUND',
      'SUMMARY_RESULT_NOT_READY',
      'SUMMARY_SOURCE_CHANGED',
      'SUMMARY_TEMPLATE_CHANGED',
      'TEMPLATE_MISMATCH',
      'TEMPLATE_SUGGEST_BUSY',
      'TEMPLATE_SUGGEST_NOT_NEEDED',
      'TITLE_BUSY',
      'TOO_MANY_ITEMS',
      'TRANSCRIBE_DONE',
      'TRANSCRIBE_NO_BROKER',
      'TRANSCRIBE_OFF',
      'TRANSCRIBE_OTHER_RUNNING',
      'TRANSCRIBE_RUNNING',
      'TRANSCRIPT_ALREADY_COPIED',
      'TRANSCRIPT_EMPTY',
      'TRANSCRIPT_EXPORT_EMPTY',
      'TRANSCRIPT_MERGE_CHAPTER_ANCHOR',
      'TRANSCRIPT_MERGE_DIFFERENT_SPEAKERS',
      'TRANSCRIPT_MERGE_NOT_ADJACENT',
      'TRANSCRIPT_NOT_DRAFT',
      'TRANSCRIPT_REDACTION_MARK_FORGED',
      'TRANSCRIPT_REPLACEMENT_HAS_PERSONAL_DATA',
      'TRANSCRIPT_RESULT_INVALID',
      'TRANSCRIPT_RESULT_NOT_FOUND',
      'TRANSCRIPT_RESULT_NOT_READY',
      'TRANSCRIPT_SEGMENT_NOT_FOUND',
      'TRANSCRIPT_SEGMENT_STALE',
      'TRANSCRIPT_TEXT_TOO_LONG',
      'TRANSCRIPT_TOO_LONG',
      'TRANSCRIPT_WORD_INVALID',
      'TRANSCRIPT_WORD_NOT_FOUND',
      'TRANSCRIPT_WORD_UNCHANGED',
      'TRANSLATE_OFF',
      'TRANSLATE_RUNNING',
      'TRANSLATION_DONE',
      'TRANSLATION_LANGUAGE_OFF',
      'TRANSLATION_NOTHING',
      'TRANSLATION_NOT_FOUND',
      'TRANSLATION_RESULT_INVALID',
      'TRANSLATION_RESULT_NOT_FOUND',
      'TRANSLATION_RESULT_NOT_READY',
      'TRANSLATION_STALE',
      'TRANSLATION_TOO_LARGE',
      'VIDEO_NOT_ENABLED',
      'VIDEO_NOT_FOUND',
      'VIDEO_TICKET_INVALID',
      'WORD_LOOKALIKES_BUSY',
    ] as const;

    for (const code of meetingsCodes) {
      const msg = describeError({ code, message: `Raw English error for ${code}` }, tVi, 'vi');
      expect(msg, code).toBe(vi.kernelErrors.codes[code]);
      expect(msg, code).not.toContain('Raw English error');
    }
  });
});
