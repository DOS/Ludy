// Invariant suite (Decision 7): route enumeration (ADR-0028, "Acceptance tests"; External-tenant gate T1; issue #693).
// Every route the HTTP app registers goes through authenticate(), the token and session check, unless it is on the
// public list below with its reason. The test builds the app with every optional part on (every module, the status
// page, the bundled Supabase Auth proxy, inbound email, provider mail webhooks, the event stream and the SPA), reads
// Hono's route table and sends each route a request without a token: a route off the list must answer 401 and must
// have called authenticate(). So a new export or download route that skips the check fails here, whatever its path.
// Keep this directory self-contained: no imports from outside test/invariant/ besides the app's own source.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { DomainError, EXTENSION_SCOPES, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import type { AuthUser } from '../../src/auth.ts';
import { EXTENSION_ROUTES } from '../../src/auth-extension.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp, type HttpDeps } from '../../src/http.ts';

// Routes anyone may reach without a token, by Hono path pattern, each with its reason. A route listed here must
// exist (the list cannot go stale), and nothing else may skip authenticate().
const PUBLIC: Record<string, string> = {
  '/healthz': 'liveness probe: says only that the process serves',
  '/readyz': 'readiness probe: schema and Supabase Auth grants, no tenant data',
  '/version': 'the build id and the migrations missing from the ledger, for the deploy smoke test (#892); no tenant data',
  '/api/config': 'what the SPA needs before sign-in (auth URL, public links); no tenant data',
  '/status': 'the public status page (#678): one line per service, nothing about an org',
  '/auth-templates/:name': 'Ludy-branded GoTrue email templates (#3577): strict allowlist of the five static HTML auth templates for the bundled auth container, zero dynamic file reads and zero tenant data',
  '/auth/v1/*': 'the proxy to Supabase Auth, where sign-up and sign-in happen; it applies its own per-client limits',
  '/webhooks/mail/:provider': "the mail provider's delivery events, checked by the provider's signature",
  '/api/inbound/email': 'the inbound mail relay, checked by INBOUND_SECRET (constant-time)',
  '/api/bank-feed/:provider/webhook':
    "a bank feed provider's signed notice (ADR-0039, #2044): the adapter checks its signature and timestamp before anything else, it is rate limited per address, stores nothing of its body, and only asks the worker for a pull of a connection that lists an account it names",
  '/api/bank-feed/:provider/webhook/:hookKey':
    "a bank feed provider's signed notice at the address of one connection (Tingee S3 of #2045, #4203, ADR-0039): the hook key in the path is looked up by its SHA-256 before anything is stored, the per-address limit and the 16 KB cap run first, and the worker verifies the provider's signature with the connection's sealed secret",
  '/api/marketplace/:adapter/webhook/:hookKey':
    "a marketplace's signed push (TikTok Shop, Shopee, Lazada; #4346, S2 of #4315) at the address of one connection: the adapter must be one the deployment runs, the per-address limit and the 16 KB cap run first, the hook key in the path is looked up by its SHA-256 before anything is stored (the org and the connection come from our own row, never the body), every answer is an empty 2xx or a 404 with a fixed code, and the worker verifies the platform's signature with the connection's sealed secret",
  '/api/marketplace/:adapter/webhook':
    "a marketplace's signed push to Ludy's OWN partner app (#5491, slice 4), the app's one callback address with no hook key: the adapter must be one the deployment runs on its own app, the per-address limit, the per-provider budget and the 16 KB cap run first, then the signature is checked with the DEPLOYMENT's app secret before any database work (a forged, stale or unreadable push is an empty 2xx that stores nothing and counts against nobody), and only a verified push goes to the definer that maps its seller to the active partner connections of that seller; every answer is an empty 2xx or a bare 404",
  '/api/webhooks/misa-amis':
    "MISA AMIS's callback with the result of a save (#3903, S4 of #3854): the body is capped and the client address limited before it is read, the HMAC of its signed `data` (the ClientID as the key, constant time) is checked before anything else is read, a refusal is a fixed code with nothing stored or logged, the organisation is found only from our own stored push row by org_refid (never from the unsigned envelope), the company code must equal the located connection's, a refid found in two organisations is refused, and a verified message is always answered 200 and only moves a row forward through finance.misa_amis.push_record",
  '/api/ads/meta/data-deletion':
    "Meta's data deletion callback for the Ads connection (ads plan section 9, #2219), POST and GET: the POST is checked by Meta's signed_request (HMAC-SHA256 with the app secret, constant time, not expired) before anything else, has a body cap, is rate limited per address, stores no body, and only queues the keyed hash of the user id for the worker, which erases the ad accounts that user granted; the GET is the status page Meta shows the person, answered by the confirmation code (128 random bits) and showing no tenant data",
  '/api/channels/zalo/webhook':
    "Zalo OA's signed notice of a customer's message (conversation core, #2304, plan docs/plan/conversations.md section 6.1): checks X-ZEvent-Signature over the raw body before anything else and refuses a body over its size cap before reading it, names no org in its path or answer, writes no tenant row (it only parks the signed body for the worker, which finds the org from the stored connection), and answers 401 to a missing or wrong signature without saying why",
  '/api/channels/telegram/webhook/:hook':
    "Telegram's webhook of customers' private-chat messages (conversation core, #3132, plan docs/plan/conversations-channels.md section 4.2): the :hook in the path is the opaque id a connection holds and names a connection's hook, never an org; the route derives the secret of that hook from the deployment's key and compares X-Telegram-Bot-Api-Secret-Token in constant time before it reads the body or asks the database, refuses a body over its size cap before reading it, answers every refusal (a missing header, a hook of the wrong shape, an unknown hook, a wrong secret) with the same 401, names no org in its path or answer, writes no tenant row (it only parks the verified update for the worker, which finds the org from the stored connection by the hook), and charges its per-address limit to refused requests only",
  '/api/channels/facebook/webhook':
    "Meta's Page webhook for comments on connected Facebook Pages (conversation core CV2, #2307, plan docs/plan/conversations.md section 6.1): GET answers the hub.verify_token subscription challenge in constant time; POST checks X-Hub-Signature-256 (HMAC-SHA256 with the app secret, constant time) over the raw body before anything else and refuses a body over its size cap before reading it, names no org in its path or answer, writes no tenant row (it only parks the signed body for the worker, which finds the org from the stored connection), and answers 401 to a missing or wrong signature without saying why",
  '/api/channels/whatsapp/webhook':
    "WhatsApp Business webhook for customers' messages (conversation core, #3131, plan docs/plan/conversations-channels.md section 4.1): GET answers the hub.verify_token subscription challenge in constant time; POST checks X-Hub-Signature-256 (HMAC-SHA256 with the WhatsApp app's secret, constant time) over the raw body before anything else and refuses a body over its size cap before reading it, names no org in its path or answer, writes no tenant row (it only parks the signed body for the worker, which finds the org from the stored connection by the phone number id), and answers 401 to a missing or wrong signature without saying why",
  '/api/meeting-platform/zoom/webhook':
    "Zoom's signed notice that a cloud recording finished (meetings integrations C3, #3175, plan docs/plan/meetings-integrations.md section 6.3; design comment on the issue): a doorbell, never data. It refuses a body over its size cap before reading it, then checks x-zm-signature (HMAC-SHA256 of v0:<timestamp>:<body> with the app's secret token, constant time, a 5 minute timestamp window) over the raw body before it looks at the event; it is rate limited per address, answers the same for a missing, malformed or wrong signature, and stores and logs nothing of the body. The one event it answers without a verified signature, if Zoom sends none, is the URL validation challenge, and only for a plainToken of [A-Za-z0-9_-]{1,128}, so the HMAC it returns can never be the signature of a v0: message. A verified recording.completed only asks the sweep to list the matching connections again at its next pass (a definer clears their last listing time; it names no org in the path or the answer, writes no recording row and downloads nothing), and answers 200 whether or not a connection matched. It exists only when ZOOM_WEBHOOK_SECRET_TOKEN is set and the Meetings module is installed",
  '/api/extension/token':
    "the Ludy extension's one-time code exchange (#2582, ADR-0047 point 10): the code (256 random bits, 5 minutes, single use, stored only as its SHA-256) is the credential and PKCE S256 binds it to the verifier only the extension holds; a body cap of 1 KB, a per-client rate limit, the code and verifier checked for shape before the database, one 400 answer for every refusal, only hashes reach SQL, and nothing of any org in the answer but for a valid exchange",
  '/api/meetings/:id/video/stream':
    "playback of one meeting's video by a short-lived signed ticket (#2703): a `<video>` cannot send the bearer header, so POST /api/meetings/:id/video/ticket (behind authenticate(), reader-checked) issues a ticket bound to the org, user, session, meeting and purpose; the route verifies it in constant time, answers one 401 for any bad ticket, and re-checks the session and the reader's access on every range request",
  '/api/stream': 'the event stream, opened with a one-time ticket that POST /api/stream/tickets issues after the session check',
  '/api/review/view': "Social's client review page (#589): a signed, expiring review link is the credential",
  '/api/review/media': 'the same review link, for the media of the post under review',
  '/api/review/file': 'the same review link, for one file of the post under review',
  '/api/review/answer': "the reviewer's answer, through the same review link",
  '/api/quote/view': "a sent quote's page (#2694): a signed, expiring, revocable quote link is the credential; rate limited per client, it answers one quote document and nothing else",
  '/api/minutes/view': "the published minutes of a meeting, for a person outside the org (#4822): the link's token is the credential, in the POST JSON body (never the URL), stored hashed, 30 day expiry, revocable; rate limited per client; one opaque 404 for an unknown, revoked, expired, switched-off or unpublished link; no-store, no-referrer and noindex; answers only the published summary, decisions and action items, never the transcript, a draft or the recording",
  '/api/quote/logo': "the logo of a sent quote's letterhead (#2814): the quote link's token is the credential, as for /api/quote/view; rate limited per client, it answers that one quote's seller logo and nothing else",
  '/api/quote/accept': 'public CRM quote direct customer self-accept (#9750): 43-char fragment token in POST JSON body (never URL), per-IP and per-token-hash rate limits, 4 KB cap, no-store/no-referrer headers, publicPageAllowed -> opaque 404, atomic server-side NUMERIC recalculation and worker Runtime.execute order finalization',
  '/api/quote/decline': 'public CRM quote direct customer decline and revision request (#11935, graduated from Step 0 #11943): 43-char 256-bit fragment token in POST JSON body (never URL), per-IP and per-token-hash rate limits, 4 KB cap, no-store/no-referrer/nosniff/noindex headers, publicPageAllowed (org_app_on(crm) + billing entitlement) -> uniform opaque 404, atomic FOR UPDATE transition guard via ludy_crm.quote_link_decline, bounded reason code enum (price|scope|timeline|other), optional scrubbed tainted note, and zero-PII Dy wake',
  '/api/sign/view': 'public eSign link view (#3324): single-use fragment token is the credential in the JSON body; rate limited per IP and token hash, enforces org_app_on and entitlement with opaque 404',
  '/api/sign/pdf': 'public eSign source PDF stream (#3324): same token in JSON body; enforces OTP gate (403 OTP_REQUIRED), bounded concurrency, and opaque 404',
  '/api/sign/otp/request': 'public eSign email OTP challenge request (#3324): same token in JSON body; rate limited per IP, token hash, and DB hourly cap',
  '/api/sign/otp/verify': 'public eSign email OTP verification (#3324): same token in JSON body; locks OTP after 5 failed attempts without leaking secrets',
  '/api/sign/passcode-verify': 'public eSign signer passcode verification (#7839): same token in JSON body; enforces org_app_on + entitlement opaque 404, per-IP and per-token rate limits, constant-time salted SHA-256 check, and 5-attempt/15-minute lockout with no-store and no-referrer headers',
  '/api/sign/submit': 'public eSign single-use submission (#3324): same token in JSON body; enforces OTP gate (403 SIGN_OTP_REQUIRED) and atomic token consume preventing concurrent replay (409 SIGN_ALREADY_SUBMITTED)',
  '/api/sign/decline': 'public eSign single-use decline (#3324): same token in JSON body; enforces OTP gate (403 SIGN_OTP_REQUIRED), atomic token consume preventing concurrent replay (409 SIGN_ALREADY_SUBMITTED), and revokes remaining envelope tokens',
  '/api/sign/delegate': 'public eSign audited signer delegation (#3819): same token in JSON body; enforces org_app_on + entitlement opaque 404, OTP gate (403 SIGN_OTP_REQUIRED), allow_delegation = true, delegation_count < 2 anti-relay cap, single-mailbox RFC validation, mail_suppression check, and atomic token consume',
  '/api/sign/attachment': 'public eSign signer supporting attachment upload (#3818): active signing token in body, OTP gate (403 SIGN_OTP_REQUIRED), <= 10 MB magic-byte verified PDF/PNG/JPEG, isolated sign_attachment storage, and opaque 404',
  '/api/sign/verify': 'public eSign certificate integrity lookup (#3324): takes certificateCode and client-hashed sealed PDF sha256; checks org_app_on + entitlement with opaque 404',
  '/api/sign/direct/view': 'public eSign direct template link view (#3551): fragment token resolves 1-signer template metadata with org_app_on + entitlement opaque 404',
  '/api/sign/direct/pdf': 'public eSign direct link template PDF stream (#3551): fragment token + optional OTP gate (403 OTP_REQUIRED), bounded concurrency, and opaque 404',
  '/api/sign/direct/otp/request': 'public eSign direct link email OTP request (#3551): rate limited per IP, token hash, email bucket, and DB hourly cap with opaque 404',
  '/api/sign/direct/otp/verify': 'public eSign direct link email OTP verify (#3551): validates 6-digit OTP, locks after 5 attempts, and returns short-lived verified claim',
  '/api/sign/direct/start': 'public eSign direct link self-service start (#3551): atomically enforces max_uses + optional OTP, instantiates sent envelope, and returns single-use signing token without storing plaintext tokens',
  '/api/sign/public-hub/:orgSlug': 'public eSign self-service template hub (#3820): GET lists only active 1-signer templates with listed_on_public_hub = true (opaque 404 when empty/off/unentitled); POST runs view/pdf/otp/start via ludy_sign.public_hub_* definers without exposing direct-link tokens',
  '/api/report/view': "Social's client report link (#643): a signed, expiring report link is the credential",
  '/cal/:file': 'the read-only .ics / webcal:// calendar feeds (#862 social, booking, #6752 personal to-dos, #9409 projects): an unguessable 43-char token hashed via SHA-256 is the credential; rate limited per IP, Cache-Control: private, no-store on project feeds, opaque 404 when off/unentitled/revoked',
  '/l/:code': 'short link redirects (#706): public by design, they only redirect to the stored target',
  '/b/:slug': 'link-in-bio pages (#707): public by design',
  '/api/booking/:org/:type':
    "a booking page's event type, its free slots and the booking itself (#1318): public by design, rate limited per IP and per event type; it shows free slots only, nothing of the host's calendar, and books through one command",
  '/b/:slug/go/:target': 'a link-in-bio link: public by design, redirects to the stored target',
  '/b/:slug/img/:file': 'a link-in-bio image: public by design',
  '/b/:slug/inquiry':
    'link-in-bio inquiry form submission (#6828): public by design, rate limited per IP and per slug, honeypot, size caps, and required consent; resolves org strictly from the published bio page via SECURITY DEFINER with org_app_on and entitlement gate returning opaque 404',
  '/assets/*': "the SPA's static files",
  '/favicon.svg': "the SPA's icon",
  '/*': 'the SPA shell (index.html) and the security headers on every response; no data',
  '/.well-known/oauth-protected-resource':
    "root RFC 9728 protected resource metadata alias for the MCP endpoint (#9026, Refs #8034): static JSON identical to /.well-known/oauth-protected-resource/mcp naming the resource, issuer, and offered scopes; no tenant data, no state",
  '/.well-known/oauth-protected-resource/mcp':
    "the MCP endpoint's RFC 9728 protected resource metadata (ADR-0051 decision 2, ADR-0032 item 9, #2975): static JSON naming the resource, the issuer and the one scope; no tenant data, no state",
  '/.well-known/oauth-authorization-server':
    "RFC 8414 authorization server metadata of the embedded OAuth 2.1 server (ADR-0032, #2975): static JSON about the deployment's endpoints and capabilities; no tenant data",
  '/.well-known/openid-configuration':
    "the OpenID Connect Discovery form of the same authorization server metadata (ADR-0032, #2975): static JSON; no tenant data",
  '/.well-known/openai-apps-challenge':
    'OpenAI Apps / Connectors Directory domain verification challenge (#9027, Refs #8034): returns 200 text/plain with the configured OPENAI_APPS_CHALLENGE_TOKEN (cache-control: public, max-age=300, standard security headers) when set, 404 when unset (never falls through to SPA index.html), and 405 on unsupported methods; no tenant data, no state',
  '/oauth/*':
    "the embedded OAuth 2.1 authorization server (ADR-0032, #2975): authorize, token, registration, revocation and JWKS. Public by protocol: a request proves itself with PKCE (S256 only), a single-use code or a rotating refresh token stored only as a hash, is rate limited per address, and grants nothing until a signed-in owner or admin consents on the SPA through /api/rpc",
  '/mcp':
    "the MCP endpoint (ADR-0051 decision 2, #2975): it does not take a browser session, only an access token the embedded authorization server issued for this resource, checked at the edge (signature, issuer, audience) and again against the live grant in the request's own transaction; with no token it answers 401 with the resource metadata challenge and runs no query",
  '/api/projects/public-roadmap/:orgSlug/:boardSlug': 'public Projects roadmap read (#4398 / #4399, ADR-0057): zero-login read via narrow orgless SECURITY DEFINER resolver checking org_app_on, billing entitlement, and board.enabled = true with identical opaque 404, per-IP rate limit, no-store/no-referrer headers, and zero exposure of internal projects, tasks, or voter hashes/emails',
  '/api/projects/public-roadmap/:orgSlug/:boardSlug/otp/request': 'public Projects roadmap email OTP challenge request (#4398 / #4399, ADR-0057): zero CAPTCHA per #203; checks org_app_on, entitlement, board.enabled, and mail_suppression with opaque 404, edge IP/board/email rate limits, 2 KB body cap, DB hourly caps in roadmap_otp, and hashes 6-digit OTP via SHA-256',
  '/api/projects/public-roadmap/:orgSlug/:boardSlug/otp/verify': 'public Projects roadmap email OTP verification (#4398 / #4399, ADR-0057): checks org_app_on, entitlement, and board.enabled with opaque 404, per-IP rate limit, 2 KB body cap, constant-time SHA-256 match locked after 5 failed attempts, and mints short-lived HMAC-signed voter claim',
  '/api/projects/public-roadmap/:orgSlug/:boardSlug/ideas': 'public Projects roadmap idea submission (#4398 / #4399, ADR-0057): requires valid HMAC voter claim (or signed-in workspace session), enforces org_app_on + entitlement + allow_submissions opaque 404/403, per-IP rate limit, 16 KB body cap, schema check, and forces tainted = true and moderation_status = pending',
  '/api/projects/public-roadmap/:orgSlug/:boardSlug/votes': 'public Projects roadmap vote toggle and unsubscribe POST (#4398 / #4399, ADR-0057): requires valid HMAC voter claim (or signed-in session) for voting or unsubscribe_token_sha256 match for POST unsubscribe, enforces org_app_on + entitlement + allow_voting, per-IP rate limit, 2 KB body cap, and stores only keyed voter_email_hash',
  '/api/v1/sign/envelopes': 'external eSign REST envelope list (#4438 / #4441): Bearer org API key hashed via SHA-256, enforces sign:read scope, org_app_on + entitlement opaque 404, per-key rate limit, and excludes hr_contract and meeting_minutes envelopes',
  '/api/v1/sign/envelopes/:id': 'external eSign REST envelope detail (#4438 / #4441): Bearer org API key hashed via SHA-256, enforces sign:read scope, org_app_on + entitlement opaque 404, excludes hr_contract and meeting_minutes envelopes, and omits signing tokens and OTPs',
  '/api/v1/sign/envelopes/:id/sealed': 'external eSign REST sealed PDF download (#4438 / #4441): Bearer org API key hashed via SHA-256, enforces sign:read scope, org_app_on + entitlement opaque 404, completed status, and excludes hr_contract and meeting_minutes envelopes',
  '/api/v1/sign/envelopes/:id/certificate': 'external eSign REST audit certificate download (#4438 / #4441): Bearer org API key hashed via SHA-256, enforces sign:read scope, org_app_on + entitlement opaque 404, completed status, and excludes hr_contract and meeting_minutes envelopes',
  '/api/v1/sign/templates': 'external eSign REST reusable template list (#4438 / #4441): Bearer org API key hashed via SHA-256, enforces sign:read scope, org_app_on + entitlement opaque 404, and never returns direct-link capability tokens',
  '/api/v1/sign/envelopes/from-template': 'external eSign REST draft-only envelope creation from template (#4438 / #4441): Bearer org API key hashed via SHA-256, enforces sign:draft scope, org_app_on + entitlement opaque 404, creates status = draft only for human review, and never auto-sends or mints signing tokens',
  '/api/sign/deposit-qr': 'post-sign non-custodial VietQR PNG image (#4723, Slice 6d): requires signed unexpired token in POST JSON body, enforces org_app_on + entitlement opaque 404, excludes hr_contract and meeting_minutes envelopes, rate-limited, returns verified PNG <= 256 KB with nosniff and no-store',
  '/api/sign/deposit-notice': 'post-sign non-blocking deposit transfer notice (#4723, Slice 6d): requires signed unexpired token, enforces org_app_on + entitlement opaque 404, excludes hr_contract and meeting_minutes envelopes, rate-limited, idempotent one-time notice/proof without altering signature validity',
  '/api/sign/comment':
    'public eSign OTP-gated signer clause Q&A comment (#6022 Slice 7c-2): requires active non-in_person signing token + verified email OTP, enforces org_app_on + entitlement opaque 404, excludes hr_contract and meeting_minutes, rate limited, 1..1000 char body capped per signer/envelope, and forces tainted = true (ADR-0018)',
  '/api/projects/github/webhook': 'GitHub App webhook receiver (#5158, ADR-0060): checks X-Hub-Signature-256 HMAC over raw bytes before JSON parse, 256 KB body cap, per-IP rate limit, delivery UUID + event allowlist, and drops off/unentitled orgs in worker',
  '/api/projects/github/webhook/:hookKey': 'GitHub PAT per-connection webhook receiver (#5158, ADR-0060): gates 32-char base64url hookKey hash via definer checking org_app_on + entitlement -> opaque 404 (ADR-0053), 256 KB cap, stores transient notice verified and cleared by worker',
  '/api/hr/careers/:orgSlug':
    'public careers portal opening list (#5383, Stage 7F, opt-in): zero CAPTCHA, checks org_app_on + entitlement with identical opaque 404, per-IP rate limit, no-store headers, and zero cross-org or internal leakage (only published openings, no candidates, no internal HR data)',
  '/api/hr/careers/:orgSlug/:openingId/apply':
    'public careers portal application submit (#5383, Stage 7F, opt-in): zero CAPTCHA, checks org_app_on + entitlement with identical opaque 404, per-IP rate limit, mandatory Vietnam PDPL (91/2025/QH15) consent, body and mime caps on the CV upload, and zero cross-org or internal leakage',
  '/api/projects/portal/view':
    'public Projects client portal view (#2603 / #5893 Slice 1, ADR-0062): 43-char 256-bit capability token in POST JSON body (stored only as SHA-256 token_hash), enforces org_app_on + entitlement opaque 404, rate limit, no-store/no-referrer headers, and strict allowlisted portal_task projection',
  '/api/projects/portal/otp/request':
    'public Projects client portal email OTP request (#2603 / #5894 Slice 2, ADR-0062): zero CAPTCHA per #203; checks org_app_on + entitlement opaque 404, mail_suppression, edge IP/email rate limits, 2 KB body cap, DB hourly caps in MACHINERY portal_otp, queues ADR-0034 transactional mail, and returns uniform opaque { sent: true } to prevent allowed_emails enumeration',
  '/api/projects/portal/otp/verify':
    'public Projects client portal email OTP verify (#2603 / #5894 Slice 2, ADR-0062): checks org_app_on + entitlement opaque 404, rate limit, 2 KB body cap, constant-time SHA-256 match locked after 5 failed attempts, and mints HttpOnly HMAC-signed session cookie scoped to /api/projects/portal',
  '/api/projects/portal/feedback':
    'public Projects client portal deliverable feedback submit (#2603 / #5894 Slice 2, ADR-0062): checks org_app_on + entitlement opaque 404, allow_client_feedback = true, optional OTP cookie when allowed_emails is set, rate limit, 8 KB body cap, max 200 entries per link, forces tainted = true (ADR-0018), and never mutates ludy_kernel.task.status',
  '/-/f/:form':
    'public Email hosted signup form (#542, Email E5, ADR-0034): GET renders server-side HTML with strict CSP, no-store/no-referrer, and opaque 404 when Email is off/unentitled; POST enforces 4 KB body cap, per-IP and per-form rate limits, optional Turnstile check when configured, and double opt-in by default',
  '/-/f/confirm/:token':
    'public Email double opt-in confirmation (#542, Email E5, ADR-0034): single-use 256-bit token hashed via SHA-256 (stored only as hash in MACHINERY opt_in_token), checks org_app_on + entitlement opaque 404, per-IP rate limit, writes append-only consent_event confirm row and activates subscription',
  '/-/u/:token':
    'public Email one-click unsubscribe (RFC 8058) and topic preference page (#543, Email E6, ADR-0034): GET and POST verify the HMAC-SHA256 token against the dedicated unsubscribe key ring (12 months of rotation overlap) with zero PII in the token, gate on publicPageAllowed (org_app_on + billing entitlement) and non-revoked standing, enforce per-IP rate limits, body size cap, strict CSP, no-store/no-referrer/noindex headers, and no app session, and return the identical generic page without mutating state for any forged, tampered, expired, revoked, or disabled-org token',
  '/api/hr/interview-booking/view':
    'public 1-time candidate interview slot-picker view (#6012, Stage 9D S9-4): zero CAPTCHA (#203), SHA-256-hashed 43-char fragment token in POST JSON body (never URL query strings), checks org_app_on + entitlement + active non-erased link with opaque 404, no-store/no-referrer headers, and zero candidate/interviewer PII',
  '/api/hr/interview-booking/book':
    'public 1-time candidate interview slot-picker confirmation (#6012, Stage 9D S9-4): zero CAPTCHA (#203), SHA-256-hashed 43-char fragment token in POST JSON body, checks org_app_on + entitlement with opaque 404, atomic single-use consume under candidate/host/link locks sharing host calendar lock with CRM, writes role-only calendar_event + audit_event, and cancels remaining active links',
  '/api/hr/preboarding/view':
    'public pre-boarding portal welcome view (#7793 Step 0 / #7795 Stage 17B): zero CAPTCHA (#203), SHA-256-hashed capability token in POST JSON body (never URL query strings), checks org_app_on + entitlement + active non-expired invite with opaque 404, no-store/no-referrer headers, and zero PII returned',
  '/api/hr/preboarding/submit':
    'public pre-boarding portal submission (#7793 Step 0 / #7795 Stage 17B): zero CAPTCHA (#203), SHA-256-hashed capability token in POST JSON body, checks org_app_on + entitlement with opaque 404, mandatory PDPL consent, SubjectVault ludy:s1: sealing, and human HR approval required before employee creation',
  '/api/hr/preboarding/ocr-id':
    'public pre-boarding optional 0-LLM ID/BHXH OCR draft (#7793 Step 0 / #7795 Stage 17B): zero CAPTCHA (#203), active token in POST body, checks org_app_on + entitlement with opaque 404, per-IP rate limit, size/mime cap, sandboxed ludy-extract only, and never stores raw ID images',
  '/api/email/preview':
    'sandboxed email template preview (#541, Email E4, email plan section 3.5): ticket-authenticated HTML preview served only for sandboxed iframe embedding (no allow-scripts, no allow-same-origin, strict CSP, nosniff, private no-store, no-referrer); ticket minted behind authenticate() for org managers with email app on, re-checks session standing on every GET',
  '/-/c/:token':
    'public Email campaign click-count and safe-redirect endpoint (#545, Email E8, ADR-0034): GET only verifies the HMAC-SHA256 token against the dedicated click/unsubscribe key ring (zero PII in the token), gates via publicPageAllowed (org_app_on + billing entitlement), resolves target_url and revision strictly from ludy_email.campaign_link in the database so no open redirect is possible, refuses tampered, unknown, expired, or off-org tokens with a generic 404 without mutating state or redirecting, sets strict CSP, no-store, no-referrer, and noindex headers, and increments click_count only when marketing_setting.click_tracking_enabled is true',
  '/-/o/:token':
    'public Email opt-in campaign open-count pixel endpoint (#9082, Email V1 D-2, ADR-0034): GET only verifies the HMAC-SHA256 token against the dedicated click/unsubscribe key ring (zero PII in the token), gates via publicPageAllowed (org_app_on + billing entitlement) and isAutomated bot filtering, returns a uniform 1x1 transparent GIF with strict CSP, no-store, no-referrer, nosniff, and noindex headers on every outcome (including invalid, expired, off-org, or unentitled tokens), and increments ludy_email.campaign.open_count only when marketing_setting.open_tracking_enabled is true',
  '/api/bot/exchange':
    'meeting bot grant exchange (#6081, L4b-3, ADR-0052): not behind a browser session; the bot proves itself with the single-use capture grant of #6089 (stored only as a hash, spent once under a row lock, one meeting, short expiry) and gets a short-lived session token stored only as a hash; behind the MEETINGS_BOT flag, org_app_on + entitlement checks, a per-IP rate limit and a small body cap, one refusal for every reason with no hint',
  '/api/bot/chunk':
    'meeting bot audio piece (#6081, L4b-3, ADR-0052): not behind a browser session; authenticated by the session token the exchange issued (checked against its stored hash in the same transaction: claimed, unexpired, capture open, recorder still an active member, meetings app on + entitled), the actor is the recorder with the bot facet and reaches only meetings.bot.chunk; 401 with no hint for every reason, piece size, count and rate caps, behind the MEETINGS_BOT flag',
  '/api/projects/gitlab/webhook/:hookKey':
    'GitLab per-connection webhook receiver (#7030 Step 0 / #7031 Slice 1, Wave 15B): gates 32-char base64url hookKey SHA-256 lookup via definer checking org_app_on + entitlement -> opaque 404 (ADR-0053), 256 KB cap, stores transient notice verified and cleared in worker via constant-time X-Gitlab-Token',
  '/api/projects/bitbucket/webhook/:hookKey':
    'Bitbucket per-connection webhook receiver (#7030 Step 0 / #7031 Slice 1, Wave 15B): gates 32-char base64url hookKey SHA-256 lookup via definer checking org_app_on + entitlement -> opaque 404 (ADR-0053), 256 KB cap, stores transient notice verified and cleared in worker via constant-time X-Hub-Signature HMAC-SHA256',
  '/api/internal/external-org/webhook':
    'optional signed external OIDC org sync webhook port (#8037 / ADR-0068 Step 2, Refs #8026): returns 404 when EXTERNAL_ORG_SYNC_MODE=off or no ExternalOrgWebhookVerifier is injected (default self-host); when enabled, enforces per-IP rate limit, 64 KB body cap, provider signature verification, timestamp replay window, and event-ID idempotency before dispatching to Runtime.execute(kernel.org.sync_external_system)',
  '/api/notes/share/view':
    'public read-only note share link view (#8344, Wave 17A Slice 2): POST JSON body with 256-bit capability token (never in URL), stored only as SHA-256 token_hash, optional expiry, revocable, optional 6-digit email OTP session verification, per-IP rate limited, checks org_app_on + entitlement with opaque 404, no-store/no-referrer/noindex headers, shared org notes only (strictly refuses visibility = private), never exposes author emails or internal org data',
  '/api/notes/share/otp/request':
    'public note share link email OTP request (#8344, Wave 17A Slice 2): optional 6-digit email OTP challenge for OTP-gated shared org note links, zero CAPTCHA (#203), checks org_app_on + entitlement with opaque 404 when link is invalid/revoked/expired, strict per-IP and per-link rate limits, and uniform opaque response against existence or email oracles',
  '/api/notes/share/otp/verify':
    'public note share link email OTP verify (#8344, Wave 17A Slice 2): verifies 6-digit email OTP for OTP-gated shared org note links, checks org_app_on + entitlement with opaque 404, attempt-limited constant-time SHA-256 match, and mints a short-lived signed read claim',
  '/api/projects/intake/view':
    'public Projects shareable intake form view (#8342, Wave 17F Slice 1): POST JSON body with 43-char 256-bit capability token (never in URL), stored only as SHA-256 token_hash, optional expiry, revocable, per-IP rate limited, checks org_app_on + entitlement with opaque 404, no-store/no-referrer/noindex headers, returns allowlisted intake form metadata only and zero internal project or org data',
  '/api/projects/intake/submit':
    'public Projects shareable intake form submission (#8342, Wave 17F Slice 1): POST JSON body with 43-char 256-bit capability token (never in URL), zero CAPTCHA (#203), checks org_app_on + entitlement with opaque 404, strict per-IP and per-form rate limits and body size cap, and writes tainted = true rows into ludy_projects.project_triage_item without touching ludy_kernel.task directly',
  '/api/projects/portal/deliverable/download':
    'public Projects client portal curated deliverable download (#8342, Wave 17F Slice 2, ADR-0062): POST JSON body with 43-char 256-bit capability token and attachmentId (never token in GET URL), enforces org_app_on + entitlement opaque 404, optional OTP session cookie/header when allowed_emails is set, strict per-attachment portal opt-in allowlist on allowlisted portal_task items, bounded concurrency, and isolated BlobStore streaming with attachment disposition and no-store/no-referrer/nosniff headers',
  '/api/finance/document-request/view':
    'public Finance document-request upload link view (#9725, Wave 4B Step 2-1): POST JSON body with 43-char 256-bit capability token (never in URL), stored only as SHA-256 link_token_hash, enforces publicPageAllowed (org_app_on + active non-viewer creator + billing entitlement) -> uniform opaque 404, per-IP and per-token-hash rate limits, 2 KiB body cap, no-store/no-referrer/nosniff/noindex headers, and minimal safe projection without internal IDs or recipient PII',
  '/api/finance/document-request/upload':
    'public Finance document-request upload link file submission (#9725, Wave 4B Step 2-1): POST multipart/form-data with 43-char 256-bit capability token (never in URL), enforces publicPageAllowed -> uniform opaque 404, per-IP + per-token-hash rate limits and ConcurrencySemaphore before bodyLimit, 10 MiB cap, magic-byte sniffType allowlist, safeFilename, and writes exclusively via ludy_finance.document_request_public_record_upload (narrow SECURITY DEFINER granted only to ludy_app, matching ludy_sign.public_record_attachment, because ludy_kernel.enter_system_context requires ludy_worker)',
  '/api/finance/balance-confirm/view':
    'public Finance online balance confirmation link view (#9888, Wave 5B-1): POST JSON body with 43-char 256-bit capability token (never in URL), stored only as SHA-256 link_token_hash, enforces publicPageAllowed (org_app_on + active non-viewer issuer with legal_entity le_scope + billing entitlement) -> uniform opaque 404, per-IP and per-token-hash rate limits, 2 KiB body cap, no-store/no-referrer/nosniff/noindex headers, and frozen snapshot projection without internal IDs',
  '/api/finance/balance-confirm/respond':
    'public Finance online balance confirmation link response (#9888, Wave 5B-1): POST JSON body with mandatory x-balance-confirm-token header before body parsing, enforces publicPageAllowed (org_app_on + active non-viewer issuer with legal_entity le_scope + billing entitlement) -> uniform opaque 404, per-IP + per-token-hash rate limits and ConcurrencyLimiter({ total: 4, perKey: 2 }), 8 KiB JSON cap, single-response already_responded 409 lock, and writes exclusively via ludy_finance.balance_confirmation_public_respond',
  '/api/v1/sign/envelopes/:id/send':
    'external eSign REST opt-in envelope send (#9930 Wave 34B): Bearer org API key hashed via SHA-256, enforces sign:send scope and org api_direct_send_enabled = true opt-in, org_app_on + entitlement opaque 404, tight per-key rate limit (10/min), and strict exclusion of hr_contract and meeting_minutes envelopes',
  '/api/social/listening/webhook/:hookKey':
    'BYO social listening and review webhook receiver (#9894 Slice 1, graduated from Step 0 #10002): gates 32-char base64url hookKey SHA-256 lookup via ludy_social.listening_webhook_lookup checking org_app_on + entitlement -> opaque 404 (ADR-0053), per-IP and per-source rate limits, 64 KB cap, constant-time HMAC-SHA256 verification against CredentialBroker-sealed source secret, and writes tainted = true rows via ludy_social.listening_webhook_ingest',
  '/api/hr/kiosk/status':
    'paired shared-device HR kiosk status heartbeat (POST only, #10095 Stage 38B S38B-2): authenticated solely by revocable SHA-256-hashed device token in x-ludy-kiosk-token header or POST JSON body (never URL query), gated via ludy_hr.public_kiosk_resolve_device + isHrAllowedForOrg (org_app_on + entitlement -> opaque 404), 30/min per-IP and per-device-hash rate limits, 2 KiB cap, no-store/no-referrer/nosniff/noindex headers, updates last_seen_at and returns zero-PII device/branch metadata',
  '/api/hr/kiosk/qr':
    'paired shared-device HR kiosk rotating QR token issuer (POST only, #10095 Stage 38B S38B-2): authenticated solely by x-ludy-kiosk-token header or POST JSON body, gated via ludy_hr.public_kiosk_resolve_device + public_kiosk_issue_qr + isHrAllowedForOrg -> opaque 404, 30/min per-IP and per-device-hash rate limits, 2 KiB cap, no-store/no-referrer/nosniff/noindex headers, returns current and next lqr1.* rotating QR tokens without exposing hmac_key',
  '/api/hr/kiosk/punch':
    'paired shared-device HR kiosk online PIN punch (POST only, #10095 Stage 38B S38B-2): authenticated solely by x-ludy-kiosk-token header or POST JSON body, gated via ludy_hr.public_kiosk_resolve_device + isHrAllowedForOrg -> opaque 404, 20/min per-IP and per-device-hash rate limits, 2 KiB cap, Node scrypt + timingSafeEqual (dummy scrypt on miss), 5-fail/15m lockout, idempotent attendance_log write via public_kiosk_pin_punch, and strictly masked zero-PII confirmation',
  '/api/hr/kiosk/offline-sync':
    'paired shared-device HR kiosk offline punch batch sync (POST only, #10095 Stage 38B S38B-2): authenticated solely by x-ludy-kiosk-token header or POST JSON body, gated via ludy_hr.public_kiosk_resolve_device + isHrAllowedForOrg -> opaque 404, 10/min per-IP and per-device-hash rate limits, 32 KiB cap, <= 50 items, optional scrypt PIN verification in tab memory, idempotent enqueue into ludy_hr.kiosk_offline_punch (review_status = pending) via public_kiosk_offline_enqueue without direct attendance_log writes',
  '/api/projects/portal/document-request/upload':
    'public Projects client portal document-request tainted file upload (#10250, Wave 32B Slice 1, graduated from Step 0 #10264): POST multipart/form-data with 43-char 256-bit capability token in x-portal-token header or multipart form field (never URL), enforces publicPageAllowed (org_app_on + billing entitlement) -> uniform opaque 404, optional OTP session cookie/header when allowed_emails is set, per-IP (10/min) + per-token (10/min) rate limits and concurrency caps (16 global / 2 per IP) before bodyLimit, <= 10 MiB magic-byte allowlist rejecting SVG/HTML/XHTML/XML/binaries, and writes exclusively via ludy_projects.portal_document_request_preflight and portal_document_request_record_upload with tainted = true',
  '/api/v1/email/send':
    'external Email API v1 transactional send (#10368, Slice 1 graduated from Step 0 #10378): Bearer unified org API key hashed via SHA-256, enforces email:send scope, org_app_on + entitlement opaque 404, Idempotency-Key, verified sender domain policy, atomic daily cap, and suppression check',
  '/api/v1/email/messages/:id':
    'external Email API v1 message status lookup (#10368, Slice 1 graduated from Step 0 #10378): Bearer unified org API key hashed via SHA-256, enforces email:read scope, org_app_on + entitlement opaque 404, and restricts reads strictly to source = email.api_v1 rows in the key org without raw payload or PII',
  '/api/projects/portal/change-order/decide':
    'public Projects client portal scope change order decision (#10401, Wave 33B Slice 1, graduated from Step 0 #10407): POST JSON with 43-char 256-bit capability token in x-portal-token header (never URL), enforces publicPageAllowed (org_app_on + billing entitlement) -> uniform opaque 404, optional x-ludy-portal-session or cookie OTP verification when allowed_emails is set, per-IP (10/min) + per-token-hash (10/min) rate limits before bodyLimit(8192), writes exclusively via ludy_projects.portal_change_order_decide with tainted = true, and never mutates project budget, hours, target dates, or milestones directly',
  '/api/v1/email/contacts/upsert':
    'external Email API v1 contact upsert (#10369, Slice 2 graduated from Step 0 #10459): Bearer unified org API key hashed via SHA-256, enforces email:contacts scope, org_app_on + entitlement opaque 404, optional Idempotency-Key, per-IP + per-key rate limits, 64 KB cap, and upserts CRM party + normalized email contact_point via ludy_email.api_v1_contact_upsert',
  '/api/v1/email/subscriptions':
    'external Email API v1 consent and subscription sync (#10369, Slice 2 graduated from Step 0 #10459): Bearer unified org API key hashed via SHA-256, enforces email:contacts scope, org_app_on + entitlement opaque 404, strict refusal of PDPL erasure and spam complaint suppressions on opt_in, attested api or double_opt_in / opt_out via ludy_email.api_v1_subscription_record',
  '/api/v1/email/audiences/:id/members':
    'external Email API v1 static audience member add/remove (#10369, Slice 2 graduated from Step 0 #10459): Bearer unified org API key hashed via SHA-256, enforces email:contacts scope, org_app_on + entitlement opaque 404, static list-only validation and org-scoped contact ownership via ludy_email.api_v1_audience_members_mutate',
  '/api/v1/email/sequences/:id/enroll':
    'external Email API v1 sequence enrollment (#10369, Slice 2 graduated from Step 0 #10459): Bearer unified org API key hashed via SHA-256, enforces email:contacts scope, org_app_on + entitlement opaque 404, requires approved active sequence and subscribed non-suppressed contact via ludy_email.api_v1_sequence_enroll',
  '/api/v1/email/templates':
    'external Email API v1.2 published transactional template discovery list (#10764, graduated from Step 0 #10766): Bearer unified org API key hashed via SHA-256, enforces email:read scope, org_app_on + entitlement opaque 404, per-IP + per-key rate limits, no-store/no-referrer/nosniff headers, and lists only active published custom transactional templates (kind = transactional, api_slug IS NOT NULL, published_version IS NOT NULL, archived_at IS NULL) via ludy_email.api_v1_templates_list',
  '/api/v1/email/templates/:id':
    'external Email API v1.2 published transactional template detail (#10764, graduated from Step 0 #10766): Bearer unified org API key hashed via SHA-256, enforces email:read scope, org_app_on + entitlement opaque 404, per-IP + per-key rate limits, no-store/no-referrer/nosniff headers, and returns one active published custom transactional template via ludy_email.api_v1_template_get',
  '/api/v1/email/domains':
    'external Email API v1.2 verified sender domain discovery (#10764, graduated from Step 0 #10766): Bearer unified org API key hashed via SHA-256, enforces email:read scope, org_app_on + entitlement opaque 404, per-IP + per-key rate limits, no-store/no-referrer/nosniff headers, and returns org sender domain readiness strictly omitting verify_token and dkim_public_key via ludy_email.api_v1_domains_list',
  '/api/notes/wiki/view':
    'public read-only multi-page Wiki share link view (#10619, Wave 34D Slice 1, graduated from Step 0 #10622): POST JSON with 43-char 256-bit capability token in x-ludy-wiki-token header or body (never URL), enforces publicPageAllowed (org_app_on + billing entitlement) -> uniform opaque 404, optional OTP session cookie/header when require_otp is true, per-IP and per-token-hash rate limits, and serves up to 100 live shared org pages in the notebook via ludy_notes.notebook_share_link_view / notebook_share_link_open',
  '/api/notes/wiki/otp/request':
    'public read-only multi-page Wiki share link email OTP request (#10619, Wave 34D Slice 1, graduated from Step 0 #10622): POST JSON with 43-char 256-bit capability token, enforces publicPageAllowed (org_app_on + billing entitlement) -> uniform opaque 404, per-IP/per-token/per-email rate limits, uniform anti-enumeration response, and queues 6-digit OTP via ludy_notes.notebook_share_otp_request',
  '/api/notes/wiki/otp/verify':
    'public read-only multi-page Wiki share link email OTP verify (#10619, Wave 34D Slice 1, graduated from Step 0 #10622): POST JSON with 43-char 256-bit capability token, enforces publicPageAllowed (org_app_on + billing entitlement) -> uniform opaque 404, per-IP/per-token/per-email rate limits, 5-attempt lockout, and verifies OTP via ludy_notes.notebook_share_otp_verify before minting an HttpOnly HMAC session cookie',
  '/api/projects/portal/defect':
    'public Projects client portal warranty defect intake (#11829, Wave 37C Step 0b #11836): POST JSON with 43-char 256-bit capability token in x-portal-token header (never URL), enforces publicPageAllowed (org_app_on + billing entitlement) -> uniform opaque 404, allow_defect_intake = true, optional OTP cookie/header when allowed_emails is set, per-IP + per-token-hash rate limits before portalBodyLimit, and writes exclusively via ludy_projects.portal_defect_submit with origin = portal_defect, tainted = true, and advisory-locked 100-ticket cap',
  '/api/projects/portal/defect/photo':
    'public Projects client portal warranty defect photo upload (#11829, Wave 37C Step 0b #11836): POST multipart/form-data with 43-char 256-bit capability token in x-portal-token header or form field (never URL), enforces publicPageAllowed (org_app_on + billing entitlement) -> uniform opaque 404, allow_defect_intake = true, optional OTP cookie/header when allowed_emails is set, per-IP + per-token-hash rate limits and concurrency caps before bodyLimit, <= 10 MiB magic-byte image/PDF allowlist, and writes exclusively via ludy_projects.portal_defect_photo_preflight and ludy_projects.portal_defect_photo_commit',
  '/api/projects/portal/csat':
    'public Projects client portal handover/milestone CSAT submission (#10803, Wave 35A Slice 1, graduated from Step 0 #10807): POST JSON with 43-char 256-bit capability token in x-portal-token header (never URL), enforces publicPageAllowed (org_app_on + billing entitlement) -> uniform opaque 404, optional x-ludy-portal-session or cookie OTP verification when allowed_emails is set, per-IP (10/min) + pre-body per-token-hash (10/min) rate limits before portalBodyLimit(4096), and writes exclusively via ludy_projects.portal_csat_submit with tainted = true and advisory-locked 50-row cap',
  '/api/projects/work-order/view':
    'public Projects subcontractor work order magic-link view (#11031, Wave 36A Slice 1, graduated from Step 0 #10977): POST JSON with 43-char 256-bit capability token in x-work-order-token header or body (never URL), enforces publicPageAllowed (org_app_on + billing entitlement) -> uniform opaque 404, per-IP + per-token-hash rate limits, no-store/no-referrer headers, and reads via ludy_projects.work_order_public_view',
  '/api/projects/work-order/submit':
    'public Projects subcontractor work order delivery submission (#11031, Wave 36A Slice 1, graduated from Step 0 #10977): POST JSON with 43-char 256-bit capability token (never URL), enforces publicPageAllowed (org_app_on + billing entitlement) -> uniform opaque 404, per-IP + pre-body per-token-hash rate limits and body size cap, and writes exclusively via ludy_projects.work_order_public_submit with tainted = true',
  '/api/projects/work-order/attachment':
    'public Projects subcontractor work order deliverable attachment upload (#11031, Wave 36A Slice 1, graduated from Step 0 #10977): POST upload with 43-char 256-bit capability token (never URL), enforces publicPageAllowed (org_app_on + billing entitlement) -> uniform opaque 404, per-IP + pre-body per-token-hash rate limits, preflight quota check via ludy_projects.work_order_public_preflight_attachment, MIME/size validation, and tainted = true metadata recording via ludy_projects.work_order_public_record_attachment',
  '/api/projects/work-order/attachments/:id':
    'public Projects subcontractor work order pending attachment removal (#11080, graduated from Step 0 #11199): DELETE with 43-char 256-bit capability token in x-work-order-token header (never URL), enforces publicPageAllowed (org_app_on + billing entitlement) -> uniform opaque 404, per-IP + per-token-hash rate limits, no-store/no-referrer headers, and removes only unsubmitted pending attachments (submission_id IS NULL) via ludy_projects.work_order_public_delete_attachment before blob cleanup',
  '/api/public/sign/engagement':
    'public eSign privacy-preserving page-by-page signer engagement telemetry (#11285, Wave 37C Slice 105, graduated from Step 0b #11292): POST JSON with 43-char 256-bit signing token in body (never URL), enforces per-IP and per-token-hash rate limits, 2048B body cap, no-store/no-referrer headers, org_app_on(org_id, sign) + billing entitlement + passcode/OTP verification -> uniform opaque 204/404, and clamps page (1..500) and dwell (100..600000 ms) via ludy_sign.public_record_page_engagement',
  '/api/public/sign/change-request':
    'public eSign counterparty clause change-request submission before signing (#11871, Wave 38B Slice 108, graduated from Step 0 #11913): POST JSON with 43-char 256-bit signing token in body (never URL), enforces per-IP and per-token-hash rate limits, 8 KiB body cap, no-store/no-referrer headers, org_app_on(org_id, sign) + billing entitlement + passcode/OTP verification -> uniform opaque 404, sanitized bounded plain text (page_number, clause_excerpt, comment), and writes exclusively via ludy_sign.public_submit_change_request',
  '/.well-known/oauth-protected-resource/partner':
    'Accounting Partner Connect RFC 9728 protected resource metadata (#11699, graduated from Step 0 #11706, ADR-0070): static JSON naming the ${PUBLIC_URL}/partner/v1 resource, issuer, and PARTNER_OFFERED_SCOPES; no tenant data, no state',
  '/api/messenger/webhooks/:hookKey':
    'Messenger Pillar 2 channel-scoped incoming webhook ingress (#11757, graduated from Step 0 #11777): pre-body hookKey shape + Bearer/X-Ludy-Webhook-Token header check, per-IP and per-hookKey rate limits, 32 KB body cap, SHA-256 lookup via ludy_messenger.incoming_webhook_resolve checking org_app_on(messenger) + entitlement, constant-time token verification with 24h rotation grace, and validated App Card posting via ludy_messenger.incoming_webhook_post',
  '/partner/v1/org':
    'Accounting Partner Connect Slice 2 org profile read (#11760, graduated from Step 0 #11765, Refs #11267, ADR-0070): ES256 partner OAuth 2.1 token (${PUBLIC_URL}/partner/v1), finance:partner:read scope, live partner_grant + org_app_on(finance) SQL gate, synchronous partner_access_audit logging',
  '/partner/v1/ledger/trial-balance':
    'Accounting Partner Connect Slice 2 trial balance read (#11760, graduated from Step 0 #11765, Refs #11267, ADR-0070): ES256 partner OAuth 2.1 token, finance:partner:read scope, live partner_grant + org_app_on(finance) SQL gate, decimal-string money DTO, synchronous partner_access_audit logging',
  '/partner/v1/vouchers':
    'Accounting Partner Connect Slice 2 vouchers read (#11760, graduated from Step 0 #11765, Refs #11267, ADR-0070): ES256 partner OAuth 2.1 token, finance:partner:read scope, live partner_grant + org_app_on(finance) SQL gate, bounded pagination, synchronous partner_access_audit logging',
  '/partner/v1/bank-lines':
    'Accounting Partner Connect Slice 2 bank lines read (#11760, graduated from Step 0 #11765, Refs #11267, ADR-0070): ES256 partner OAuth 2.1 token, finance:partner:read scope, live partner_grant + org_app_on(finance) SQL gate, bounded pagination, synchronous partner_access_audit logging',
  '/partner/v1/tax/snapshots':
    'Accounting Partner Connect Slice 2 tax snapshots read (#11760, graduated from Step 0 #11765, Refs #11267, ADR-0070): ES256 partner OAuth 2.1 token, finance:partner:read scope, live partner_grant + org_app_on(finance) SQL gate, bounded pagination, synchronous partner_access_audit logging',
  '/partner/v1/sync/delta':
    'Accounting Partner Connect Slice 2 incremental sync delta read (#11760, graduated from Step 0 #11765, Refs #11267, ADR-0070): ES256 partner OAuth 2.1 token, finance:partner:read scope, live partner_grant + org_app_on(finance) SQL gate, bounded cursor pagination, synchronous partner_access_audit logging',
  '/partner/v1/dossiers':
    'Accounting Partner Connect Slice 2 accounting dossiers read (#11760, graduated from Step 0 #11765, Refs #11267, ADR-0070): ES256 partner OAuth 2.1 token, finance:partner:dossier scope, live partner_grant + org_app_on(finance) SQL gate, bounded pagination, synchronous partner_access_audit logging',
  '/partner/v1/document-requests':
    'Accounting Partner Connect Slice 2 document requests read and create (#11760, graduated from Step 0 #11765, Refs #11267, ADR-0070): ES256 partner OAuth 2.1 token, finance:partner:doc-request scope, live partner_grant + org_app_on(finance) SQL gate, mutations via Runtime.execute(), synchronous partner_access_audit logging',
  '/partner/v1/proposals/journal':
    'Accounting Partner Connect Slice 2 journal proposal submission (#11760, graduated from Step 0 #11765, Refs #11267, ADR-0070): ES256 partner OAuth 2.1 token, finance:partner:propose scope, live partner_grant + org_app_on(finance) SQL gate, zero direct ledger posting (approval queue via Runtime.execute()), synchronous partner_access_audit logging',
  '/partner/v1/proposals/reconciliation':
    'Accounting Partner Connect Slice 2 reconciliation proposal submission (#11760, graduated from Step 0 #11765, Refs #11267, ADR-0070): ES256 partner OAuth 2.1 token, finance:partner:propose scope, live partner_grant + org_app_on(finance) SQL gate, zero direct ledger posting (approval queue via Runtime.execute()), synchronous partner_access_audit logging',
  '/partner/v1/proposals':
    'Accounting Partner Connect Slice 2 partner proposals status list (#11760, graduated from Step 0 #11765, Refs #11267, ADR-0070): ES256 partner OAuth 2.1 token, finance:partner:propose scope, live partner_grant + org_app_on(finance) SQL gate, bounded pagination, synchronous partner_access_audit logging',
  '/api/v1/email/send-batch':
    'external Email API v1.3 batch transactional send (#11819, graduated from Step 0 #11821): Bearer unified org API key hashed via SHA-256, enforces email:send scope, org_app_on + entitlement opaque 404, required Idempotency-Key, per-IP + per-key rate limits, 512 KB cap, 1..100 items, verified sender domain policy, suppression refusal, atomic daily cap, optional sendAt and tags via ludy_email.api_v1_resolve_batch_context and ludy_email.api_v1_send_batch',
  '/api/v1/email/messages/:id/cancel':
    'external Email API v1.3 scheduled transactional message cancel (#11819, graduated from Step 0 #11821): Bearer unified org API key hashed via SHA-256, enforces email:send scope, org_app_on + entitlement opaque 404, per-IP + per-key rate limits, and atomically cancels only source = email.api_v1 rows in status = scheduled (409 otherwise) via ludy_email.api_v1_message_cancel',
  '/api/v1/email/suppressions':
    'external Email API v1.3 org-scoped suppression list read (#11819, graduated from Step 0 #11821): Bearer unified org API key hashed via SHA-256, enforces email:read scope, org_app_on + entitlement opaque 404, per-IP + per-key rate limits, no-store/no-referrer/nosniff headers, and returns paginated active org suppressions with masked hash prefixes (never raw PII) via ludy_email.api_v1_suppressions_list',
  '/webhooks/mail/org/:provider/:webhookKey':
    'per-org BYO email provider signed delivery webhook (#11940, graduated from Step 0 #11996): validates provider allowlist (resend|ses|postmark) and 32-hex webhookKey before per-IP rate limit and 512 KiB body cap, sets Cache-Control: no-store, gates via ludy_email.provider_account_webhook_lookup (org_app_on(email) + active tenant + webhook_configured = true + purpose = webhook secret only) + runtime.appOn(..., email) + entitledTo(..., email) -> opaque 404, verifies provider signature/auth before JSON.parse, and enqueues events strictly bound to the authenticated org_id via ludy_email.provider_event_enqueue',
  '/api/projects/portal/proof/file':
    'public Projects client portal visual proof revision binary fetch (#12078, Wave 38A Slice 1, graduated from Step 0 #12051): POST JSON with 43-char 256-bit capability token in x-portal-token header or body (never URL), enforces publicPageAllowed (org_app_on + billing entitlement) -> uniform opaque 404, optional OTP session cookie/header when allowed_emails is set, per-IP and per-token-hash rate limits plus bounded concurrency before bodyLimit, verifies portal_visible = true and non-archived proof ownership via ludy_projects.portal_proof_file, and streams isolated BlobStore bytes with attachment CSP, nosniff, no-store, no-referrer, and noindex headers',
  '/api/projects/portal/proof/pin':
    'public Projects client portal visual proof coordinate pin creation (#12078, Wave 38A Slice 1, graduated from Step 0 #12051): POST JSON with 43-char 256-bit capability token in x-portal-token header or body (never URL), zero CAPTCHA (#203), enforces publicPageAllowed (org_app_on + billing entitlement) -> uniform opaque 404, optional OTP session cookie/header when allowed_emails is set, per-IP + pre-body per-token-hash rate limits before portalBodyLimit, and writes exclusively via ludy_projects.portal_proof_pin_create with tainted = true and bounded pin caps',
  '/api/projects/portal/proof/decide':
    'public Projects client portal visual proof revision approval or changes-requested decision (#12078, Wave 38A Slice 1, graduated from Step 0 #12051): POST JSON with 43-char 256-bit capability token in x-portal-token header or body (never URL), zero CAPTCHA (#203), enforces publicPageAllowed (org_app_on + billing entitlement) -> uniform opaque 404, optional OTP session cookie/header when allowed_emails is set, per-IP + pre-body per-token-hash rate limits before portalBodyLimit, binds decision to exact revisionId, and writes exclusively via ludy_projects.portal_proof_decide with tainted = true',
  '/p/:slug':
    'public one-page campaign landing page (#12123, Wave D3, graduated from Step 0 #12131): validates slug before per-IP rate limit, sets strict CSP, no-store, no-referrer, and nosniff headers, gates via publicPageAllowed (org_app_on(social) + billing entitlement) and ludy_social.landing_page_view -> uniform opaque 404 for unknown, draft, archived, or off-org pages, and renders strictly escaped campaign copy and lead form',
  '/p/:slug/submit':
    'public one-page campaign landing page lead submission (#12123, Wave D3, graduated from Step 0 #12131): validates slug before per-IP/per-slug rate limits and 24 KB body cap, sets Cache-Control: no-store, checks honeypot, optional Turnstile when configured, required PDPL consent, and publicPageAllowed (org_app_on(social) + billing entitlement) -> uniform opaque 404, records PII-free attribution/consent in ludy_social.landing_page_submission via ludy_social.landing_page_submit, and parks tainted lead payload in conversation_inbound_pending for worker Runtime.execute() CRM deal, optional opt-in email sequence, and Dy lead wake processing',
  '/p/:slug/img/:file':
    'public one-page campaign landing page hero image (#12123, Wave D3, graduated from Step 0 #12131): validates slug and UUID before per-IP rate limit, gates via publicPageAllowed (org_app_on(social) + billing entitlement) and ludy_social.landing_page_file -> uniform opaque 404, and streams only the published page hero media blob with nosniff and safe headers',
  '/api/projects/portal/site-log/photo':
    'public Projects client portal daily site log photo binary fetch (#12328, Wave 39B Slice 1, graduated from Step 0 #12301): POST JSON with 43-char 256-bit capability token in x-portal-token header or body (never URL), enforces publicPageAllowed (org_app_on + billing entitlement) -> uniform opaque 404, optional OTP session cookie/header when allowed_emails is set, per-IP and per-token-hash rate limits plus bounded concurrency before bodyLimit, verifies portal_visible = true site log photo ownership via ludy_projects.portal_site_log_photo_meta, and streams isolated BlobStore bytes with attachment CSP, nosniff, no-store, no-referrer, and noindex headers',
  '/api/web-chat/widget.js':
    'public embeddable website live chat widget script (#12307, Wave E5, graduated from Step 0 #12324): GET-only static zero-tenant-data JavaScript bundle with Cross-Origin-Resource-Policy: cross-origin, nosniff, and plain-text XSS-safe rendering (zero raw HTML in messages)',
  '/api/web-chat/config':
    'public website live chat widget configuration read (#12307, Wave E5, graduated from Step 0 #12324): GET/OPTIONS validating widgetKey and explicit per-widget allowed_origins CORS (never wildcard with credentials), per-IP rate limit, publicPageAllowed (org_app_on(social) + billing entitlement) -> uniform opaque 404, no-store/no-referrer headers, and allowlisted public widget copy only',
  '/api/web-chat/sessions':
    'public website live chat visitor session bootstrap (#12307, Wave E5, graduated from Step 0 #12324): POST/OPTIONS validating widgetKey and explicit per-widget allowed_origins CORS, per-IP and DB hourly rate limits, 4 KB body cap, publicPageAllowed (org_app_on(social) + billing entitlement) -> uniform opaque 404, minting opaque 256-bit visitor session token stored only as SHA-256 in MACHINERY web_chat_session',
  '/api/web-chat/messages':
    'public website live chat visitor message poll and send (#12307, Wave E5, graduated from Step 0 #12324): GET/POST/OPTIONS authenticating strictly via X-Ludy-Web-Chat-Widget and X-Ludy-Web-Chat-Token headers (never URL query), explicit per-widget allowed_origins CORS, per-IP and per-session rate limits, 8 KB body cap, publicPageAllowed (org_app_on(social) + billing entitlement) -> uniform opaque 404, parking inbound visitor text into conversation_inbound_pending for worker Runtime.execute() ingestion with sender_unverified = true and returning bounded plain-text conversation messages only',
  '/api/web-chat/read':
    'public website live chat visitor read receipt (#12307, Wave E5, graduated from Step 0 #12324): POST/OPTIONS authenticating strictly via X-Ludy-Web-Chat-Widget and X-Ludy-Web-Chat-Token headers (never URL query), explicit per-widget allowed_origins CORS, per-IP and per-session rate limits, 2 KB body cap, publicPageAllowed (org_app_on(social) + billing entitlement) -> uniform opaque 404, and advancing visitor_read_seq and outbound delivery_state = read for that single session conversation only',
  '/api/order/view':
    'public Sales Order tracking and payment page JSON read (#12303, Wave E1, graduated from Step 0 #12323): POST JSON with 43-char 256-bit capability token in body only (never URL), per-IP rate limit, publicPageAllowed (org_app_on(crm) + billing entitlement) -> uniform opaque 404, no-store, no-referrer, and noindex headers, returning only order summary, lines, VietQR/bank payment info, and shipment tracking status with zero buyer or recipient PII',
  '/api/order/logo':
    'public Sales Order seller letterhead logo fetch (#12303, Wave E1, graduated from Step 0 #12323): POST JSON with 43-char 256-bit capability token in body only (never URL), per-IP rate limit and bounded concurrency cap, publicPageAllowed (org_app_on(crm) + billing entitlement) -> uniform opaque 404, streaming only the seller logo blob with nosniff, no-store, no-referrer, and noindex headers',
  '/api/customer-portal/view':
    'public Unified Customer Self-Service Hub JSON read (#12389, Wave F3, graduated from Step 0 #12399): POST JSON with 43-char 256-bit capability token in body only (never URL), 1 KB body cap, per-IP rate limit, publicPageAllowedOrg (org_app_on(crm) + billing entitlement) -> uniform opaque 404, no-store, no-referrer, and noindex headers, returning strictly allowlisted summaries of the canonical non-erased party Quotes, Sales Orders, Retainers, and Bookings',
  '/api/customer-portal/logo':
    'public Unified Customer Self-Service Hub seller letterhead logo fetch (#12389, Wave F3, graduated from Step 0 #12399): POST JSON with 43-char 256-bit capability token in body only (never URL), 1 KB body cap, per-IP rate limit and bounded concurrency cap, publicPageAllowed (org_app_on(crm) + billing entitlement) -> uniform opaque 404, streaming only the seller logo blob with nosniff, no-store, no-referrer, and noindex headers',
  '/p/:slug/checkout':
    'public landing page self-service mini-catalog direct VietQR order checkout (#12504, Wave G1, graduated from Step 0 #12533): validates slug before per-IP/per-slug rate limits and 24 KB body cap, checks honeypot, optional Turnstile when configured, required PDPL consent, and dual-module publicPageAllowed + landingPageCheckoutAllowed (org_app_on(social) + org_app_on(crm) + billing entitlement for both) -> uniform opaque 404, atomically validates item quantities and optional Wave F1 promo code via ludy_social.landing_page_checkout to create a pending Sales Order only (never auto-posting ledger/invoice/stock), and returns signed /-/order#<token> with Referrer-Policy: no-referrer and Cache-Control: no-store',
  '/p/:slug/promo-check':
    'public landing page self-service mini-catalog promo code preview (#12504, Wave G1, graduated from Step 0 #12533): validates slug before per-IP/per-slug rate limits and 24 KB body cap, gates via dual-module publicPageAllowed + landingPageCheckoutAllowed (org_app_on(social) + org_app_on(crm) + billing entitlement for both) -> uniform opaque 404, computes exact NUMERIC discount via ludy_social.landing_page_promo_preview with uniform anti-enumeration invalid response, and sets Cache-Control: no-store and Referrer-Policy: no-referrer',
  '/p/:slug/restock-waitlist':
    'public landing page "tell me when it is back" waitlist form for a sold-out mini-catalog item (#12849, Wave I5, graduated from Step 0 #12884): POST only, validates slug before per-IP/per-slug rate limits and body cap, checks honeypot, optional Turnstile when configured, required PDPL consent, and dual-module publicPageAllowed + landingPageCheckoutAllowed (org_app_on(social) + org_app_on(crm) + billing entitlement for both) -> uniform opaque 404, stores one waitlist row via ludy_social.landing_page_restock_waitlist_join, and answers the same body for a new and an already waiting contact (no PII, UUID or membership disclosure) with Cache-Control: no-store and Referrer-Policy: no-referrer',
  '/api/feedback/view':
    'public post-order and post-booking CSAT feedback link view (#12508, Wave G4, graduated from Step 0 #12532): POST JSON with 43-char 256-bit capability token in body only (never URL), 1 KB body cap, per-IP and per-token-hash rate limits, publicPageAllowed (org_app_on(crm) + billing entitlement) -> uniform opaque 404, no-store/no-referrer/noindex headers, and zero customer PII',
  '/api/feedback/submit':
    'public post-order and post-booking CSAT feedback submission (#12508, Wave G4, graduated from Step 0 #12532): POST JSON with 43-char 256-bit capability token in body only (never URL), 4 KB body cap, per-IP and per-token-hash rate limits, publicPageAllowed (org_app_on(crm) + billing entitlement) -> uniform opaque 404, single-submission idempotency, bounded comment/displayName, explicit public_consent opt-in, and writes exclusively via ludy_crm.feedback_link_submit',
  '/api/customer-portal/feedback':
    'public Unified Customer Self-Service Hub inline post-order and post-booking CSAT submission (#12508, Wave G4, graduated from Step 0 #12532): POST JSON with 43-char 256-bit customer portal capability token in body only (never URL), 4 KB body cap, per-IP and per-token-hash rate limits, publicPageAllowed (org_app_on(crm) + billing entitlement) -> uniform opaque 404, single-submission idempotency per delivered order or attended booking of the canonical non-erased party, and writes exclusively via ludy_crm.customer_portal_feedback_submit',
  '/api/order/return-claim':
    'public Sales Order tracking page self-service return, exchange, and warranty claim submission (#12631, Wave H5, graduated from Step 0 #12635): POST JSON with 43-char 256-bit order capability token in body only (never URL), 8 KB body cap, per-IP and per-token-hash rate limits, publicPageAllowed (org_app_on(crm) + billing entitlement) -> uniform opaque 404, delivered-order and line validation, single-open-claim-per-line guard, bounded reason and evidence note, zero raw UUIDs, no-store/no-referrer/noindex headers, and writes exclusively via ludy_crm.order_return_claim_submit',
  '/api/customer-portal/return-claim':
    'public Unified Customer Self-Service Hub self-service return, exchange, and warranty claim submission (#12631, Wave H5, graduated from Step 0 #12635): POST JSON with 43-char 256-bit customer portal capability token in body only (never URL) plus XOR-masked targetRef (zero raw UUIDs), 8 KB body cap, per-IP and per-token-hash rate limits, publicPageAllowed (org_app_on(crm) + billing entitlement) -> uniform opaque 404, canonical non-erased party and delivered-order line ownership validation, single-open-claim-per-line guard, bounded reason and evidence note, no-store/no-referrer/noindex headers, and writes exclusively via ludy_crm.customer_portal_return_claim_submit',
  '/q/:code':
    'offline-to-online campaign QR redirect (#12630, Wave H4, graduated from Step 0 #12636): GET only, rate limited per IP, no-store and no-referrer headers, gates via publicPageAllowedOrg (org_app_on(social) + billing entitlement, plus crm entitlement for booking_page targets) -> uniform opaque 404, increments zero-PII daily scan counter via ludy_social.campaign_qr_resolve, and redirects strictly to verified internal org routes (/p/<slug>, /b/<slug>, /-/b/<org>/<slug>) with sanitized utm_source=qr&utm_medium=offline&utm_campaign=<slug> (zero external URLs, zero open redirects)',
  '/api/gift-card/view':
    'public digital gift card and prepaid store credit balance view (#12629, Wave H3, graduated from Step 0 #12638): POST JSON with 43-char 256-bit capability token in body only (never URL), 1 KB body cap, per-IP and per-token-hash rate limits, publicPageAllowed (org_app_on(crm) + billing entitlement) -> uniform opaque 404, Referrer-Policy: no-referrer, Cache-Control: no-store, noindex, and zero cross-org/PII/UUID leakage',
  '/api/payment-collection/:provider/webhook/:hookKey':
    'Wave 25-1 (#12908, graduated from Step 0 #12907): Tingee live payment collection signed webhook at per-connection :hookKey address (mirrors /api/bank-feed/:provider/webhook/:hookKey: per-IP rate limit, 16 KB cap, SHA-256 hookKey lookup via API-only definer checking org_app_on(finance) -> opaque 404, zero broker.open in API edge; worker verifies HMAC-SHA512 + +/-5 min replay window and files pending finance.voucher.record proposal)',
  '/api/payment-collection/:provider/webhook/:orgId':
    'Wave 25-1 (#12908, graduated from Step 0 #12907): sandbox-only payment collection webhook route (dev/tests only, raw-body HMAC-SHA512 + +/-5 min replay window, per-IP rate limit, 16 KB cap, never opens live org credentials)',
  '/api/payment-disbursement/:provider/webhook/:hookKey':
    'Wave 26-1 (#12946, graduated from Step 0 #12945, docs/plan/tingee-disbursement.md): Tingee supplier batch payout signed webhook at per-connection :hookKey address (per-IP rate limit, 16 KB cap, SHA-256 hookKey lookup via API-only definer checking org_app_on(finance) -> opaque 404, zero broker.open in API edge; worker verifies HMAC-SHA512 + +/-5 min replay window and queues only pending finance.voucher.record proposals)',
  '/api/internal/billing/invalidate':
    'POST only optional signed internal billing cache-invalidation route (#12738, Slice 1D, graduated from Step 0 #13029): returns opaque 404 when BILLING_ENTITLEMENTS_URL is unset (default self-host); when enabled, enforces per-IP rate limit, 4 KB body cap, active/previous kid HMAC-SHA256 signature verification, +-300s replay window, and canonical UUID orgId before emitting PG NOTIFY ludy_billing_invalidate',
  '/api/projects/portal/rfi-submittal/decide':
    'Client Portal RFI & Submittal sign-off decision endpoint (#13145, Wave 45B Slice 1, graduated from Step 0 #13133): POST JSON with 43-char 256-bit portal capability token in x-portal-token header only, per-IP and per-token-hash rate limits before 16 KB body cap, publicPageAllowed (org_app_on(projects) + billing entitlement) -> opaque 404, OTP check when allowed_emails is configured, and tainted append-only portal_decision entry recorded via ludy_projects.portal_rfi_submittal_decide',
  '/api/channels/oauth/return-origin':
    'dual-domain OAuth callback return-origin lookup (#13286, graduated from Step 0 #13291): POST only, 1 KB body cap, per-IP rate limit (60/min), Cache-Control: no-store, takes only { provider, state } (43-char base64url hashed via SHA-256 against a dedicated ChannelOAuthAttempt record in definer-only ludy_kernel.oauth_record, isolated from MCP records and never consuming ludy_kernel.oauth_state), returns ONLY { returnOrigin: string | null } strictly re-validated against appOrigins(config) (APP_URL + APP_URL_ALIASES, no https->http downgrade), and exposes zero org, user, or tenant PII',
  '/api/help-center/:orgSlug':
    'public CRM Help Center FAQ portal list and accent-insensitive search (#13306, Slice 1 graduated from Step 0 #13309): GET only, rate-limited per IP, strict PUBLIC_PAGE_CSP and Cache-Control: no-store, gated via publicPageAllowed (ludy_crm.public_page_org(help_center) + runtime.appEntitled(orgId, crm) -> uniform opaque 404 when disabled, unentitled, or missing), invokes ludy_crm.help_center_public_list(text,text) returning only published articles in active collections with zero org_id, draft, archived, or updated_by PII exposure',
  '/api/help-center/:orgSlug/articles/:articleSlug':
    'public CRM Help Center single published article view (#13306, Slice 1 graduated from Step 0 #13309): GET only, rate-limited per IP, strict PUBLIC_PAGE_CSP and Cache-Control: no-store, gated via publicPageAllowed (ludy_crm.public_page_org(help_center) + runtime.appEntitled(orgId, crm) -> uniform opaque 404), invokes ludy_crm.help_center_public_article(text,text) returning only one published article in an active collection with zero org_id, draft, archived, or updated_by PII exposure',
  '/api/help-center/:orgSlug/articles/:articleSlug/vote':
    'public CRM Help Center article helpful/unhelpful vote (#13306, Slice 1 graduated from Step 0 #13309): POST only, 1 KB JSON body cap, per-IP and per-target rate limits, drops automated/bot traffic via isAutomated, strict PUBLIC_PAGE_CSP and Cache-Control: no-store, gated via publicPageAllowed (ludy_crm.public_page_org(help_center) + runtime.appEntitled(orgId, crm) -> uniform opaque 404), invokes ludy_crm.help_article_public_vote(text,text,boolean) with zero org_id or PII exposure',
  '/api/help-center/:orgSlug/inquiry':
    'public CRM Help Center website escalation inquiry form (#13308, Slice 3 graduated from Step 0 #13342): POST only, strict 4 KB body cap, per-IP/per-org/per-IP-per-org WindowRateLimiter + zero-CAPTCHA HMAC challenge (public-edge.ts), drops automated/bot traffic via isAutomated and honeypot field, requires explicit PDPL consent, strict PUBLIC_PAGE_CSP and Cache-Control: no-store, gated via publicPageAllowed (ludy_crm.public_page_org(help_center) + runtime.appEntitled(orgId, crm) -> uniform opaque 404), invokes ludy_crm.help_center_public_inquiry_submit(text,text,text,text,text,text) queueing into web_inquiry Inbox channel with sender_unverified = true and party_id = NULL',
  '/api/v1/social/channels':
    'external Social REST API v1 connected channel list (#13453, graduated from Step 0 #13462): Bearer org API key hashed via SHA-256, enforces social:read scope, optional allowed_channel_set_ids scoping, org_app_on + entitlement opaque 404, and per-IP + per-key rate limits',
  '/api/v1/social/channel-sets':
    'external Social REST API v1 channel-set list (#13453, graduated from Step 0 #13462): Bearer org API key hashed via SHA-256, enforces social:read scope, optional allowed_channel_set_ids scoping, org_app_on + entitlement opaque 404, and per-IP + per-key rate limits',
  '/api/v1/social/media':
    'external Social REST API v1 media upload (#13453, graduated from Step 0 #13462): Bearer org API key hashed via SHA-256, enforces social:media scope, org_app_on + entitlement opaque 404, per-IP + per-key rate limits, upload concurrency guards, org 24h upload quota, magic-byte sniffing, and SOCIAL_VIDEO_MAX_BYTES ceiling storing source = social files',
  '/api/v1/social/posts':
    'external Social REST API v1 post create/schedule/publish (#13453, graduated from Step 0 #13462): Bearer org API key hashed via SHA-256, enforces social:draft (draft) or social:publish (schedule/immediate) scope, org_app_on + entitlement opaque 404, required idempotency key, allowed_channel_set_ids scoping, strict 403 refusal on fourEyes/clientApproval/multi-approval channels, coverFileId validation, and audit logging',
  '/api/v1/social/posts/:id':
    'external Social REST API v1 post status lookup (#13453, graduated from Step 0 #13462): Bearer org API key hashed via SHA-256, enforces social:read scope, optional allowed_channel_set_ids scoping, org_app_on + entitlement opaque 404, and per-IP + per-key rate limits',
  '/api/mail/message-preview':
    'Ludy Mail Slice 2b (#13487, graduated from Step 0 #13404, ADR-0071): ticket-authenticated sandboxed HTML email preview route served strictly for iframe embedding (no allow-scripts, no allow-same-origin, default-src none, form-action none, img-src data: by default and https: data: only with explicit allowRemoteImages opt-in, nosniff, private no-store, no-referrer); ticket minted behind authenticate() for authorized mailbox members with mail app on, re-checks active session standing and mail.message.preview_source RLS on every GET',
  '/api/web-chat/attachments/:id':
    'outbound media attachment download for the website live chat widget (#13812, graduated from Step 0 #13839): capability-gated by X-Ludy-Web-Chat-Token + ludy_kernel.web_chat_attachment_get + publicPageAllowed(social) -> opaque 404, nosniff + sandbox CSP + private no-store',
};

// Public routes an open PR adds. CI runs the base branch's copy of this suite on a PR, so a new public route is listed
// here first, in a PR of its own; the PR that adds the route moves it into PUBLIC. A route here may be public and may
// not exist yet; the stale-list check below skips it, and nothing else does.
const PENDING: Record<string, string> = {
};
const isPublic = (path: string) => Object.hasOwn(PUBLIC, path) || Object.hasOwn(PENDING, path);

const WEB_DIST = mkdtempSync(join(tmpdir(), 'ludy-route-coverage-'));
writeFileSync(join(WEB_DIST, 'index.html'), '<!doctype html><title>Ludy</title>');

function app(authenticate: HttpDeps['authenticate']) {
  const config = loadConfig({
    DATABASE_URL: 'postgres://localhost/x',
    AUTH_JWT_SECRET: 'x'.repeat(32),
    AUTH_ISSUER: 'ludy-auth',
    AUTH_UPSTREAM_URL: 'http://127.0.0.1:9',
    INBOUND_DOMAIN: 'inbound.example.com',
    INBOUND_SECRET: 'y'.repeat(32),
    STATUS_FILE: join(WEB_DIST, 'status.json').replace(/^[A-Za-z]:[\\/]/, '/').replace(/\\/g, '/'),
    WEB_DIST,
  });
  const runtime = { installed: () => true, modules: () => ['kernel', 'finance', 'social', 'crm'] } as unknown as Runtime;
  const unused = {} as never;
  return createHttpApp({
    config,
    runtime,
    store: {} as BlobStore,
    authenticate,
    pool: {} as pg.Pool,
    aiEnabled: false,
    mailer: { name: 'test', enabled: true, sendRetrySafety: 'unsafe', send: unused, parseWebhook: () => [] } as unknown as NonNullable<HttpDeps['mailer']>,
    // An adapter that takes signed notices, so the bank feed route is registered and listed (ADR-0039, #2044).
    bankFeedWebhooks: { bank_sandbox: { id: 'bank_sandbox', hosts: [], verifyWebhook: () => [] } } as unknown as NonNullable<HttpDeps['bankFeedWebhooks']>,
    bankFeedHooks: { bank_tingee: { id: 'bank_tingee', hosts: [], hookTimestampFresh: () => true, verifyHook: () => 'ok' } } as unknown as NonNullable<HttpDeps['bankFeedHooks']>,
    disbursementHooks: { disbursement_tingee: { id: 'disbursement_tingee', hosts: [], isTimestampFresh: () => true, verifyWebhook: () => ({ ok: false, reason: 'signature' }) } } as unknown as NonNullable<HttpDeps['disbursementHooks']>,
    paymentCollectionLiveHooks: { tingee: { id: 'tingee', hosts: [], isTimestampFresh: () => true, verifyWebhook: () => ({ ok: false, reason: 'malformed' }) } } as unknown as NonNullable<HttpDeps['paymentCollectionLiveHooks']>,
    paymentCollectionHooks: { sandbox: { provider: { id: 'sandbox', hosts: [], isTimestampFresh: () => true, verifyWebhook: () => ({ ok: false, reason: 'malformed' }) }, resolveSecret: async () => null } } as unknown as NonNullable<HttpDeps['paymentCollectionHooks']>,
    // A marketplace that takes signed pushes, so its route is registered and listed (#4346).
    // And Ludy's own partner app for it (#5491), so the app-level route without a hook key is registered and listed too.
    marketplacePush: { adapters: ['shopee'], apps: { shopee: { publicField: 'partnerId', publicId: '1000012', fill: { partnerId: '1000012', partnerKey: 'route-coverage-partner-key' } } } },
    // Projects GitHub App webhook secret (#5158, ADR-0060), so POST /api/projects/github/webhook and /:hookKey are registered and listed.
    broker: { id: 'route-coverage-key' } as unknown as NonNullable<HttpDeps['broker']>,
    githubWebhook: { appWebhookSecret: 'g'.repeat(32) },
    // The ClientID of MISA AMIS, so its callback is registered and listed (#3903).
    misaAmisCallback: { clientId: 'misa-client-id-0001' },
    // The Meta app of Ads, so the data deletion callback is registered and listed (ads plan section 9, #2219).
    adsDeletion: { appSecret: 'z'.repeat(32) },
    // The Zalo app and its OA secret key, so the webhook of customers' messages is registered and listed (conversation core, #2304).
    zaloWebhook: { appId: '4318000000000000001', oaSecretKey: 'k'.repeat(24) },
    // The keys of Telegram's per-connection secret, so the bot chats webhook is registered and listed (conversation core, #3132).
    telegramWebhook: { keys: () => [Buffer.alloc(32, 1)] },
    // The Meta app and its verify token, so the Page webhook is registered and listed (conversation core CV2, #2307).
    facebookWebhook: { appSecret: 's'.repeat(32), verifyToken: 'v'.repeat(24) },
    // Zoom's secret token, so the recording webhook is registered and listed (meetings integrations C3, #3175).
    zoomWebhook: { secretToken: 'z'.repeat(24) },
    // The WhatsApp app's secret and verify token, so its webhook is registered and listed (conversation core, #3131).
    whatsappWebhook: { appSecret: 'w'.repeat(32), verifyToken: 'u'.repeat(24) },
    stream: { hub: { ready: false }, tickets: unused, slots: unused, recheckSeconds: 30 } as unknown as NonNullable<HttpDeps['stream']>,
    // The MCP endpoint's authorization server, so /mcp, /oauth/* and the well-known routes are registered and listed (#2975).
    oauth: { provider: { callback: () => async () => undefined }, issuer: 'http://localhost', resource: 'http://localhost/mcp', partnerResource: 'http://localhost/partner/v1', verifyAccessToken: async () => null, verifyPartnerAccessToken: async () => null } as unknown as NonNullable<HttpDeps['oauth']>,
  });
}

// What the probe needs of an app: its route table and a way to send it a request.
type App = Pick<Hono, 'routes' | 'request'>;

// One request per registered method and path: Hono lists each handler and middleware of a route, so duplicates fold.
function routesOf(target: App): Array<{ method: string; path: string }> {
  const seen = new Map<string, { method: string; path: string }>();
  for (const route of target.routes) seen.set(`${route.method} ${route.path}`, { method: route.method, path: route.path });
  return [...seen.values()];
}

// A concrete URL for a path pattern: each parameter and wildcard becomes a harmless value.
const concrete = (path: string) => path.replace(/:[A-Za-z]+/g, 'x').replace(/\*$/, 'x').replace(/^x$/, '/x');

// The routes that answered a request without a token without calling authenticate() and without a 401.
async function unprotected(target: App, calls: { count: number }): Promise<string[]> {
  const open: string[] = [];
  for (const { method, path } of routesOf(target)) {
    if (isPublic(path)) continue;
    calls.count = 0;
    const verb = method === 'ALL' ? (path.startsWith('/api/rpc') ? 'POST' : 'GET') : method;
    const init: RequestInit = verb === 'GET' ? { method: verb } : { method: verb, headers: { 'content-type': 'application/json' }, body: '{}' };
    const response = await target.request(concrete(path), init);
    if (response.status !== 401 || calls.count === 0) open.push(`${method} ${path} (${response.status}, authenticate called ${calls.count} times)`);
  }
  return open;
}

function refusingAuthenticate(calls: { count: number }): HttpDeps['authenticate'] {
  return async () => {
    calls.count += 1;
    throw new DomainError('UNAUTHENTICATED', 401, 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn');
  };
}

describe('route enumeration (ADR-0028, gate T1)', () => {
  it('sends every non-public route through authenticate(), and refuses it without a token', async () => {
    const calls = { count: 0 };
    const target = app(refusingAuthenticate(calls));
    // The app is built with every optional part on, so the table holds the export and download routes.
    const paths = routesOf(target).map((r) => r.path);
    for (const path of ['/api/rpc/*', '/api/files/:id', '/api/export/journal.xlsx', '/api/export/vat-01gtgt.xml', '/api/org-export/:part']) {
      expect(paths, path).toContain(path);
    }
    // Most of the table is behind the check: a probe that reached none of it would prove nothing.
    expect(routesOf(target).filter((r) => !isPublic(r.path)).length).toBeGreaterThan(15);
    expect(await unprotected(target, calls)).toEqual([]);
  });

  it('lists only routes that exist, so the public list cannot grow stale', () => {
    const paths = new Set(routesOf(app(refusingAuthenticate({ count: 0 }))).map((r) => r.path));
    expect(Object.keys(PUBLIC).filter((path) => !paths.has(path))).toEqual([]);
    // A pending route leaves PENDING when it moves into PUBLIC.
    expect(Object.keys(PENDING).filter((path) => Object.hasOwn(PUBLIC, path))).toEqual([]);
  });

  it('keeps /p/:slug/restock-waitlist POST-only (#12849)', () => {
    const registered = routesOf(app(refusingAuthenticate({ count: 0 }))).filter((r) => r.path === '/p/:slug/restock-waitlist');
    expect(registered.length).toBe(1);
    for (const route of registered) expect(route.method, `/p/:slug/restock-waitlist must be POST-only, found ${route.method}`).toBe('POST');
  });

  it('keeps /api/internal/billing/invalidate POST-only (#12738)', () => {
    const registered = routesOf(app(refusingAuthenticate({ count: 0 }))).filter((r) => r.path === '/api/internal/billing/invalidate');
    expect(registered.length).toBeGreaterThanOrEqual(1);
    for (const route of registered) expect(route.method, `/api/internal/billing/invalidate must be POST-only, found ${route.method}`).toBe('POST');
  });

  it('keeps /api/channels/oauth/return-origin POST-only (#13286)', () => {
    const registered = routesOf(app(refusingAuthenticate({ count: 0 }))).filter((r) => r.path === '/api/channels/oauth/return-origin');
    expect(registered.length).toBe(1);
    for (const route of registered) {
      expect(route.method, `/api/channels/oauth/return-origin must be POST-only, found ${route.method}`).toBe('POST');
    }
  });

  it('pins HTTP methods on /api/help-center/* routes (#13306, #13308)', () => {
    const registered = routesOf(app(refusingAuthenticate({ count: 0 })));
    const helpCenterRoutes = registered.filter(
      (r) =>
        r.path === '/api/help-center/:orgSlug' ||
        r.path === '/api/help-center/:orgSlug/articles/:articleSlug' ||
        r.path === '/api/help-center/:orgSlug/articles/:articleSlug/vote' ||
        r.path === '/api/help-center/:orgSlug/inquiry',
    );
    expect(helpCenterRoutes.length).toBe(4);
    for (const route of helpCenterRoutes) {
      if (route.path === '/api/help-center/:orgSlug' || route.path === '/api/help-center/:orgSlug/articles/:articleSlug') {
        expect(['GET', 'HEAD'], `${route.path} must be GET-only, found ${route.method}`).toContain(route.method);
      } else if (
        route.path === '/api/help-center/:orgSlug/articles/:articleSlug/vote' ||
        route.path === '/api/help-center/:orgSlug/inquiry'
      ) {
        expect(route.method, `${route.path} must be POST-only, found ${route.method}`).toBe('POST');
      }
    }
  });

  it('keeps /-/c/:token GET-only once registered (#545)', () => {
    const registered = routesOf(app(refusingAuthenticate({ count: 0 }))).filter((r) => r.path === '/-/c/:token');
    for (const route of registered) {
      expect(['GET', 'HEAD'], `/-/c/:token must be GET-only, found ${route.method}`).toContain(route.method);
    }
  });

  it('keeps /api/mail/message-preview GET-only once registered (#13355, #13404)', () => {
    const registered = routesOf(app(refusingAuthenticate({ count: 0 }))).filter((r) => r.path === '/api/mail/message-preview');
    for (const route of registered) {
      expect(['GET', 'HEAD'], `/api/mail/message-preview must be GET-only, found ${route.method}`).toContain(route.method);
    }
  });

  it('keeps /api/v1/social/* routes restricted to their declared HTTP methods once registered (#13453)', () => {
    const allowed: Record<string, readonly string[]> = {
      '/api/v1/social/channels': ['GET', 'HEAD'],
      '/api/v1/social/channel-sets': ['GET', 'HEAD'],
      '/api/v1/social/media': ['POST'],
      '/api/v1/social/posts': ['POST'],
      '/api/v1/social/posts/:id': ['GET', 'HEAD'],
    };
    const routes = routesOf(app(refusingAuthenticate({ count: 0 })));
    for (const [path, methods] of Object.entries(allowed)) {
      const registered = routes.filter((r) => r.path === path);
      expect(registered.length, path).toBeGreaterThanOrEqual(1);
      for (const route of registered) {
        expect(methods, `${path} must allow only ${methods.join('/')}, found ${route.method}`).toContain(route.method);
      }
    }
  });

  it('keeps /-/o/:token GET-only once registered (#9082)', () => {
    const registered = routesOf(app(refusingAuthenticate({ count: 0 }))).filter((r) => r.path === '/-/o/:token');
    expect(registered.length).toBeGreaterThanOrEqual(1);
    for (const route of registered) {
      expect(['GET', 'HEAD'], `/-/o/:token must be GET-only, found ${route.method}`).toContain(route.method);
    }
  });

  it('keeps /api/projects/work-order/attachments/:id DELETE-only once registered (#11080)', () => {
    const registered = routesOf(app(refusingAuthenticate({ count: 0 }))).filter((r) => r.path === '/api/projects/work-order/attachments/:id');
    expect(registered.length).toBeGreaterThanOrEqual(1);
    for (const route of registered) {
      expect(route.method, `/api/projects/work-order/attachments/:id must be DELETE-only, found ${route.method}`).toBe('DELETE');
    }
  });

  it('keeps /api/projects/portal/proof/* routes POST-only once registered (#12051)', () => {
    const proofPaths = new Set([
      '/api/projects/portal/proof/file',
      '/api/projects/portal/proof/pin',
      '/api/projects/portal/proof/decide',
    ]);
    const registered = routesOf(app(refusingAuthenticate({ count: 0 }))).filter((r) => proofPaths.has(r.path));
    expect(registered.length).toBe(3);
    for (const route of registered) {
      expect(route.method, `${route.path} must be POST-only, found ${route.method}`).toBe('POST');
    }
  });

  it('keeps /api/projects/portal/site-log/photo POST-only once registered (#12301, #12328)', () => {
    const registered = routesOf(app(refusingAuthenticate({ count: 0 }))).filter(
      (r) => r.path === '/api/projects/portal/site-log/photo',
    );
    expect(registered.length).toBe(1);
    for (const route of registered) {
      expect(route.method, `${route.path} must be POST-only, found ${route.method}`).toBe('POST');
    }
  });

  it('keeps /p/:slug and /p/:slug/img/:file GET-only and /p/:slug/submit POST-only (#12123)', () => {
    const registered = routesOf(app(refusingAuthenticate({ count: 0 })));
    const landingRoutes = registered.filter(
      (r) => r.path === '/p/:slug' || r.path === '/p/:slug/img/:file' || r.path === '/p/:slug/submit',
    );
    const paths = new Set(landingRoutes.map((r) => r.path));
    expect(paths).toEqual(new Set(['/p/:slug', '/p/:slug/img/:file', '/p/:slug/submit']));
    for (const route of landingRoutes) {
      if (route.path === '/p/:slug' || route.path === '/p/:slug/img/:file') {
        expect(['GET', 'HEAD'], `${route.path} must be GET-only, found ${route.method}`).toContain(route.method);
      } else if (route.path === '/p/:slug/submit') {
        expect(route.method, `/p/:slug/submit must be POST-only, found ${route.method}`).toBe('POST');
      }
    }
  });

  it('pins HTTP methods on /api/web-chat/* routes (#12307)', () => {
    const registered = routesOf(app(refusingAuthenticate({ count: 0 })));
    const webChatRoutes = registered.filter((r) => r.path.startsWith('/api/web-chat/'));
    const requiredPaths = new Set([
      '/api/web-chat/widget.js',
      '/api/web-chat/config',
      '/api/web-chat/sessions',
      '/api/web-chat/messages',
      '/api/web-chat/read',
      '/api/web-chat/attachments/:id',
    ]);
    const optionalPendingPaths = new Set<string>();
    const presentPaths = new Set(webChatRoutes.map((r) => r.path));
    for (const p of requiredPaths) expect(presentPaths.has(p), `missing required route ${p}`).toBe(true);
    for (const p of presentPaths) {
      expect(requiredPaths.has(p) || optionalPendingPaths.has(p), `unexpected /api/web-chat/* route ${p}`).toBe(true);
    }
    for (const route of webChatRoutes) {
      if (route.path === '/api/web-chat/widget.js') {
        expect(['GET', 'HEAD'], `${route.path} must be GET-only, found ${route.method}`).toContain(route.method);
      } else if (route.path === '/api/web-chat/config' || route.path === '/api/web-chat/attachments/:id') {
        expect(['GET', 'HEAD', 'OPTIONS'], `${route.path} must be GET/OPTIONS only, found ${route.method}`).toContain(route.method);
      } else if (route.path === '/api/web-chat/sessions' || route.path === '/api/web-chat/read') {
        expect(['POST', 'OPTIONS'], `${route.path} must be POST/OPTIONS only, found ${route.method}`).toContain(route.method);
      } else if (route.path === '/api/web-chat/messages') {
        expect(['GET', 'HEAD', 'POST', 'OPTIONS'], `${route.path} must be GET/POST/OPTIONS only, found ${route.method}`).toContain(route.method);
      }
    }
  });

  it('catches a download route registered ahead of the check', async () => {
    // The mistake this test exists for: a route registered before app.use('/api/*', ...) runs without it, whatever its
    // path, as the public review routes do on purpose. Built the way createHttpApp builds its routes.
    const calls = { count: 0 };
    const authenticate = refusingAuthenticate(calls);
    const leaky = new Hono();
    leaky.get('/healthz', (c) => c.json({ ok: true }));
    leaky.get('/api/export/leak.xlsx', (c) => c.body('the books'));
    leaky.use('/api/*', async (c, next) => {
      try {
        await authenticate(c.req.header('authorization'));
      } catch {
        return c.json({ code: 'UNAUTHENTICATED' }, 401);
      }
      await next();
    });
    leaky.get('/api/export/journal.xlsx', (c) => c.body('checked'));
    expect(await unprotected(leaky, calls)).toEqual(['GET /api/export/leak.xlsx (200, authenticate called 0 times)']);
  });
});

// The Ludy extension token (#2582, ADR-0047 point 10). authenticate() hands the app a user made from a token; the edge then
// refuses every route that is not on the token's list (auth-extension.ts: EXTENSION_ROUTES), before any handler. This
// enumerates the whole route table with such a user, so a route added tomorrow is refused to a token unless someone puts
// it on the list, in a PR the security review reads. Nothing that reads a meeting's content is on it.
const UUID = randomUUID();
// Every scope a token may hold (the runtime's list): a token with all of them reaches exactly the listed routes, and a token with one scope only those of that scope (B2, #3166, the `agenda` scope).
const ALL_SCOPES = [...EXTENSION_SCOPES];

function extensionAuthenticate(scopes: readonly string[]): HttpDeps['authenticate'] {
  return async (): Promise<AuthUser> => ({
    userId: UUID,
    email: '',
    name: null,
    aal: 'aal1',
    sessionId: '',
    mfaAt: null,
    extension: { tokenId: randomUUID(), orgId: UUID, userId: UUID, scopes: scopes as never, expiresAt: '2027-01-01T00:00:00.000Z' },
  });
}

// A concrete URL for a path pattern, with a UUID where the pattern takes an id.
const concreteWithIds = (path: string) => path.replace(/:[A-Za-z]+/g, UUID).replace(/\*$/, 'x').replace(/^x$/, '/x');

async function edgeRefused(target: App, method: string, path: string): Promise<boolean> {
  const verb = method === 'ALL' ? 'POST' : method;
  const init: RequestInit =
    verb === 'GET' ? { method: verb, headers: { authorization: 'Bearer crx_test' } } : { method: verb, headers: { authorization: 'Bearer crx_test', 'content-type': 'application/json' }, body: '{}' };
  const response = await target.request(path, init);
  if (response.status !== 403) return false;
  const body = (await response.json().catch(() => null)) as { code?: string } | null;
  return body?.code === 'FORBIDDEN';
}

describe('route enumeration with an extension token (#2582)', () => {
  const listed = (method: string, path: string) =>
    EXTENSION_ROUTES.some((r) => r.method === method && r.path.replace(':id', UUID) === path);

  it('refuses a token on every route of the table but the listed ones', async () => {
    const target = app(extensionAuthenticate(ALL_SCOPES));
    const open: string[] = [];
    for (const { method, path } of routesOf(target)) {
      if (isPublic(path)) continue;
      if (!(await edgeRefused(target, method, concreteWithIds(path)))) open.push(`${method} ${path}`);
    }
    // The routes a token passes the edge on are exactly the table's own: a wildcard (the RPC) stays closed for every
    // procedure but the listed ones, checked next, and the stream, files, exports and meeting media reads stay closed.
    const expected = routesOf(target)
      .filter(({ path }) => !isPublic(path))
      .filter(({ method, path }) => EXTENSION_ROUTES.some((r) => r.path.replace(':id', UUID) === concreteWithIds(path) && (r.method === method || method === 'ALL')))
      .map(({ method, path }) => `${method} ${path}`);
    // Concretized wildcard paths ('/api/rpc/x') name no listed route, so a wildcard route is in `open` only if listed.
    expect(open.sort()).toEqual(expected.sort());
  });

  it('opens exactly the listed routes to a token that holds their scope, and refuses them to one that does not', async () => {
    const holder = app(extensionAuthenticate(ALL_SCOPES));
    const other = app(extensionAuthenticate(['somethingelse']));
    for (const route of EXTENSION_ROUTES) {
      const path = route.path.replace(':id', UUID);
      expect(await edgeRefused(holder, route.method, path), `${route.method} ${route.path} for the scope holder`).toBe(false);
      expect(await edgeRefused(other, route.method, path), `${route.method} ${route.path} for another scope`).toBe(route.scope !== null ? true : false);
    }
    // A token with one scope opens the routes of that scope and the scope-free ones, and nothing of another scope: the agenda scope opens no meetings route and the meetings scope no agenda route.
    for (const scope of ALL_SCOPES) {
      const single = app(extensionAuthenticate([scope]));
      for (const route of EXTENSION_ROUTES) {
        const path = route.path.replace(':id', UUID);
        expect(await edgeRefused(single, route.method, path), `${route.method} ${route.path} for a token with only ${scope}`).toBe(route.scope !== null && route.scope !== scope);
      }
    }
    // A listed path with another method, a trailing slash, a different case, an encoded segment or a dot segment is no route.
    for (const route of EXTENSION_ROUTES) {
      const path = route.path.replace(':id', UUID);
      const wrongMethod = route.method === 'GET' ? 'POST' : 'GET';
      expect(await edgeRefused(holder, wrongMethod, path), `${wrongMethod} ${path}`).toBe(true);
      expect(await edgeRefused(holder, route.method, `${path}/`), `${path}/`).toBe(true);
      // A percent-encoded letter: the router decodes it to the listed route, the edge reads the raw path and refuses.
      expect(await edgeRefused(holder, route.method, `${path.slice(0, -1)}%${path.charCodeAt(path.length - 1).toString(16)}`), `${path} encoded`).toBe(true);
      // Another case reaches no /api route at all (the SPA shell answers), so it can never run a handler.
      const upper = await holder.request(path.toUpperCase(), { method: route.method, headers: { authorization: 'Bearer crx_test' } });
      expect((await upper.text()).includes('"code"'), path.toUpperCase()).toBe(false);
    }
    expect(await edgeRefused(holder, 'POST', '/api/rpc/meetings%2Fcreate')).toBe(true);
    expect(await edgeRefused(holder, 'POST', '/api/rpc/meetings/create/../get')).toBe(true);
  });

  it('keeps every way to read a meeting, a file or the account closed to a token', async () => {
    const target = app(extensionAuthenticate(ALL_SCOPES));
    const closed: Array<[string, string]> = [
      ['POST', '/api/rpc/meetings/get'],
      ['POST', '/api/rpc/meetings/list'],
      ['POST', '/api/rpc/meetings/delete'],
      ['POST', '/api/rpc/meetings/readers/add'],
      ['POST', '/api/rpc/meetings/settings/get'],
      // Private meeting notes read and full-overwrite routes stay closed to tokens (#8827): tokens may only append timestamped lines via POST /api/rpc/meetings/notesAppend.
      ['POST', '/api/rpc/meetings/notesGet'],
      ['POST', '/api/rpc/meetings/notesSave'],
      ['POST', '/api/rpc/meetings/results/notesGet'],
      ['POST', '/api/rpc/meetings/results/notesSave'],
      // The member's calendar (B1, #3165): only the `agenda` scope's one read (listed in auth-extension.ts) reaches it; the list, the suggestion, the switch and the link stay closed to every token.
      ['POST', '/api/rpc/meetings/agenda/list'],
      ['POST', '/api/rpc/meetings/agenda/suggest'],
      ['POST', '/api/rpc/meetings/agenda/setReadEvents'],
      ['POST', '/api/rpc/meetings/agenda/link'],
      ['POST', '/api/rpc/extension/tokens/list'],
      ['POST', '/api/rpc/extension/tokens/revoke'],
      ['POST', '/api/rpc/me/get'],
      // Full notification reads and mutations stay closed to tokens (#4886): desktop only gets the narrow metadata feed.
      ['POST', '/api/rpc/notifications/list'],
      ['POST', '/api/rpc/notifications/read'],
      ['POST', '/api/rpc/notifications/mute'],
      // Notes and personal to-dos (Notes v2 E4, #3555 / #3560): the extension's `notes` scope will be write-only; every read route stays closed to a token.
      ['POST', '/api/rpc/notes/get'],
      ['POST', '/api/rpc/notes/list'],
      ['POST', '/api/rpc/notes/search'],
      ['POST', '/api/rpc/notes/panel'],
      ['POST', '/api/rpc/notes/exportMine'],
      ['POST', '/api/rpc/notes/todoPlan'],
      ['POST', '/api/rpc/notes/organize'],
      ['POST', '/api/rpc/notes/vyResults'],
      ['POST', '/api/rpc/notes/privateCounts'],
      ['POST', '/api/rpc/notes/todos/list'],
      ['POST', '/api/rpc/notes/todos/get'],
      ['POST', '/api/rpc/notes/todos/myWork'],
      ['POST', '/api/rpc/notes/todos/counts'],
      ['POST', '/api/rpc/notes/create'],
      ['POST', '/api/rpc/notes/update'],
      ['POST', '/api/rpc/notes/setVisibility'],
      ['POST', '/api/rpc/notes/delete'],
      ['POST', '/api/rpc/notes/versions'],
      ['POST', '/api/rpc/notes/restoreVersion'],
      ['POST', '/api/rpc/notes/templates/list'],
      ['POST', '/api/rpc/notes/templates/create'],
      ['POST', '/api/rpc/notes/templates/update'],
      ['POST', '/api/rpc/notes/templates/delete'],
      ['POST', '/api/rpc/notes/todos/create'],
      ['POST', '/api/rpc/notes/todos/update'],
      ['POST', '/api/rpc/notes/todos/complete'],
      ['POST', '/api/rpc/notes/todos/delete'],
      ['POST', '/api/rpc/notes/attachments/list'],
      ['POST', '/api/rpc/notes/attachments/delete'],
      ['POST', `/api/notes/${UUID}/attachments`],
      ['POST', `/api/mail/drafts/${UUID}/attachments`],
      ['GET', `/api/notes/attachments/${UUID}`],
      ['POST', `/api/projects/${UUID}/tasks/${UUID}/attachments`],
      ['GET', `/api/projects/attachments/${UUID}`],
      ['POST', `/api/projects/${UUID}/comms/threads/${UUID}/messages/${UUID}/attachments`],
      ['GET', `/api/projects/comms/attachments/${UUID}`],
      ['POST', '/api/rpc/messenger/attachmentList'],
      ['POST', `/api/messenger/channels/${UUID}/attachments`],
      ['GET', `/api/messenger/channels/${UUID}/attachments/${UUID}`],
      ['DELETE', `/api/messenger/channels/${UUID}/attachments/${UUID}`],
      ['POST', '/api/rpc/projects/comms/bookmarks/list'],
      ['POST', '/api/rpc/projects/comms/bookmarks/add'],
      ['POST', '/api/rpc/projects/comms/bookmarks/remove'],
      ['POST', '/api/rpc/projects/comms/attachments/list'],
      ['POST', '/api/rpc/projects/comms/attachments/delete'],
      ['POST', '/api/rpc/projects/comms/threads/decisionNoteDraft'],
      ['POST', '/api/rpc/projects/task/listSubIssues'],
      ['POST', '/api/rpc/projects/task/createSubIssue'],
      ['POST', '/api/rpc/projects/task/setParent'],
      ['POST', '/api/rpc/projects/task/attachmentsList'],
      ['POST', '/api/rpc/projects/task/attachmentsDelete'],
      ['POST', '/api/rpc/projects/issueTemplates/list'],
      ['POST', '/api/rpc/projects/issueTemplates/create'],
      ['POST', '/api/rpc/projects/issueTemplates/update'],
      ['POST', '/api/rpc/projects/issueTemplates/delete'],
      // Projects Client Portal Document Requests (Wave 32B Slice 1, #10250): authenticated download and RPC management stay closed to extension tokens.
      ['GET', `/api/projects/portal/document-requests/${UUID}/download`],
      ['POST', '/api/rpc/projects/portal/docRequests/list'],
      ['POST', '/api/rpc/projects/portal/docRequests/create'],
      ['POST', '/api/rpc/projects/portal/docRequests/review'],
      ['POST', '/api/rpc/projects/portal/docRequests/delete'],
      // Projects Visual Deliverable Proofing (Wave 38A Slice 1, #12078): authenticated revision upload/download and RPCs stay closed to extension tokens.
      ['POST', `/api/projects/${UUID}/proofs/${UUID}/revisions`],
      ['GET', `/api/projects/proofs/revisions/${UUID}`],
      ['POST', '/api/rpc/projects/proofs/list'],
      ['POST', '/api/rpc/projects/proofs/get'],
      ['POST', '/api/rpc/projects/proofs/create'],
      ['POST', '/api/rpc/projects/proofs/update'],
      ['POST', '/api/rpc/projects/proofs/pinCreate'],
      ['POST', '/api/rpc/projects/proofs/pinResolve'],
      ['POST', '/api/rpc/projects/proofs/pinLinkTask'],
      ['POST', '/api/rpc/projects/proofs/decide'],
      ['POST', '/api/rpc/projects/proofs/archive'],
      // Projects Daily Site Logs (Wave 39B Slice 1, #12328, graduated from Step 0 #12301): authenticated photo upload/download and RPCs stay closed to extension tokens.
      ['POST', `/api/projects/${UUID}/site-logs/${UUID}/photos`],
      ['GET', `/api/projects/site-logs/photos/${UUID}`],
      ['POST', '/api/rpc/projects/siteLogs/list'],
      ['POST', '/api/rpc/projects/siteLogs/get'],
      ['POST', '/api/rpc/projects/siteLogs/create'],
      ['POST', '/api/rpc/projects/siteLogs/update'],
      ['POST', '/api/rpc/projects/siteLogs/publish'],
      ['POST', '/api/rpc/projects/siteLogs/delete'],
      ['POST', '/api/rpc/projects/siteLogs/photoUpdate'],
      ['POST', '/api/rpc/projects/siteLogs/photoDelete'],
      // Projects Subcontractor Work Packages & Progress Acceptance Certificates (Wave 40B Slice 1, #12415): authenticated RPCs stay closed to extension tokens.
      ['POST', '/api/rpc/projects/subcontracts/list'],
      ['POST', '/api/rpc/projects/subcontracts/get'],
      ['POST', '/api/rpc/projects/subcontracts/summary'],
      ['POST', '/api/rpc/projects/subcontracts/create'],
      ['POST', '/api/rpc/projects/subcontracts/update'],
      ['POST', '/api/rpc/projects/subcontracts/delete'],
      ['POST', '/api/rpc/projects/subcontracts/createCert'],
      ['POST', '/api/rpc/projects/subcontracts/updateCert'],
      ['POST', '/api/rpc/projects/subcontracts/decideCert'],
      ['POST', '/api/rpc/projects/subcontracts/deleteCert'],
      // Projects Site Material Delivery Receipts & BOQ Consumption Tracking (Wave 41B Slice 1, #12551): authenticated RPCs stay closed to extension tokens.
      ['POST', '/api/rpc/projects/materialReceipts/list'],
      ['POST', '/api/rpc/projects/materialReceipts/get'],
      ['POST', '/api/rpc/projects/materialReceipts/summary'],
      ['POST', '/api/rpc/projects/materialReceipts/create'],
      ['POST', '/api/rpc/projects/materialReceipts/update'],
      ['POST', '/api/rpc/projects/materialReceipts/delete'],
      ['POST', '/api/rpc/projects/materialReceipts/decide'],
      // Projects Punch List, Site Verification Photos & Client Handover Sign-Off (Wave 42B Slice 1, #12670): authenticated photo upload/download and RPCs stay closed to extension tokens.
      ['POST', `/api/projects/${UUID}/punch-items/${UUID}/photos`],
      ['GET', `/api/projects/punch-items/photos/${UUID}`],
      ['POST', '/api/rpc/projects/punchItems/list'],
      ['POST', '/api/rpc/projects/punchItems/get'],
      ['POST', '/api/rpc/projects/punchItems/summary'],
      ['POST', '/api/rpc/projects/punchItems/create'],
      ['POST', '/api/rpc/projects/punchItems/update'],
      ['POST', '/api/rpc/projects/punchItems/transition'],
      ['POST', '/api/rpc/projects/punchItems/delete'],
      ['POST', '/api/rpc/projects/punchItems/deletePhoto'],
      ['POST', '/api/rpc/projects/handovers/list'],
      ['POST', '/api/rpc/projects/handovers/get'],
      ['POST', '/api/rpc/projects/handovers/create'],
      ['POST', '/api/rpc/projects/handovers/update'],
      ['POST', '/api/rpc/projects/handovers/markReady'],
      ['POST', '/api/rpc/projects/handovers/sign'],
      ['POST', '/api/rpc/projects/handovers/void'],
      ['POST', '/api/rpc/projects/handovers/delete'],
      // Projects Equipment, Machinery & Shared Tool Check-Out / Return Log (Wave 43B Slice 1, #12912): authenticated photo upload/download and RPCs stay closed to extension tokens.
      ['POST', `/api/projects/${UUID}/equipment-checkouts/${UUID}/photos`],
      ['GET', `/api/projects/equipment-checkouts/photos/${UUID}`],
      ['POST', '/api/rpc/projects/equipmentAssets/list'],
      ['POST', '/api/rpc/projects/equipmentAssets/get'],
      ['POST', '/api/rpc/projects/equipmentAssets/create'],
      ['POST', '/api/rpc/projects/equipmentAssets/update'],
      ['POST', '/api/rpc/projects/equipmentAssets/delete'],
      ['POST', '/api/rpc/projects/equipmentCheckouts/list'],
      ['POST', '/api/rpc/projects/equipmentCheckouts/get'],
      ['POST', '/api/rpc/projects/equipmentCheckouts/summary'],
      ['POST', '/api/rpc/projects/equipmentCheckouts/create'],
      ['POST', '/api/rpc/projects/equipmentCheckouts/update'],
      ['POST', '/api/rpc/projects/equipmentCheckouts/returnCheckout'],
      ['POST', '/api/rpc/projects/equipmentCheckouts/cancel'],
      ['POST', '/api/rpc/projects/equipmentCheckouts/deletePhoto'],
      // Projects Drawing & Document Revision Register (Wave 44B Slice 1, #13028): authenticated revision file upload/download and RPCs stay closed to extension tokens.
      ['POST', `/api/projects/${UUID}/drawings/${UUID}/revisions`],
      ['GET', `/api/projects/drawings/revisions/${UUID}`],
      ['POST', '/api/rpc/projects/drawings/list'],
      ['POST', '/api/rpc/projects/drawings/get'],
      ['POST', '/api/rpc/projects/drawings/create'],
      ['POST', '/api/rpc/projects/drawings/update'],
      ['POST', '/api/rpc/projects/drawings/archive'],
      ['POST', '/api/rpc/projects/drawings/delete'],
      ['POST', '/api/rpc/projects/drawings/listRevisions'],
      ['POST', '/api/rpc/projects/drawings/approveIfc'],
      ['POST', '/api/rpc/projects/drawings/supersede'],
      ['POST', '/api/rpc/projects/drawings/deleteRevision'],
      // Projects @Vy Drawing Advisor (Wave 44B Slice 3, #13100): metered click-only advisor stays closed to extension tokens.
      ['POST', '/api/rpc/projects/drawingAdvisor/analyze'],
      ['GET', `/api/meetings/${UUID}/audio`],
      ['GET', `/api/meetings/${UUID}/video`],
      ['GET', `/api/files/${UUID}`],
      ['POST', `/api/files/uploads/${UUID}/complete`],
      ['POST', '/api/files'],
      ['POST', '/api/stream/tickets'],
      ['POST', '/api/extension/authorize'],
      ['GET', '/api/org-export/x'],
      ['GET', '/api/export/journal.xlsx'],
    ];
    for (const [method, path] of closed) {
      expect(listed(method, path), `${method} ${path} must not be on the token's list`).toBe(false);
      expect(await edgeRefused(target, method, path), `${method} ${path}`).toBe(true);
    }
  });

  it('lists no route that does not exist, and none that reads content', async () => {
    const target = app(extensionAuthenticate(ALL_SCOPES));
    const paths = new Set(routesOf(target).map((r) => r.path));
    for (const route of EXTENSION_ROUTES) {
      // The RPC procedures live under the one wildcard route; every other entry is a route of its own.
      const own = route.path.startsWith('/api/rpc/') ? '/api/rpc/*' : route.path;
      expect(paths.has(own), `${route.method} ${route.path}`).toBe(true);
      expect(route.path, 'a route that streams media or files').not.toMatch(/\/(audio|video|attachments)$|^\/api\/(files|notes\/attachments|projects\/attachments)\/:id$|export/);
    }
  });
});
