// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7): the routes that run without a session, classed against the per-org app gate (ADR-0053 section 3, slice c C2).
// An org's owner can switch an app off; a public address of that app must then answer like one that never existed, and an app's webhook must be dropped.
// Every public route in route-coverage.test.ts (its PUBLIC and PENDING lists) carries a class here, so a public route added later fails this test until
// someone says whether it is an app's (and where the gate is) or kernel's. Reads route-coverage.test.ts as text, so this directory stays self-contained.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

type Gate =
  // The SQL function that finds the org asks ludy_kernel.org_app_on, and the route answers its own not-found body.
  | 'sql'
  // The handler goes through a runtime query or command, which refuses MODULE_OFF (a ticket route maps it to its bad-ticket answer).
  | 'runtime'
  // Acknowledged (2xx) and dropped where the org is found, in SQL, so a provider keeps its subscription.
  | 'dropped'
  // Kernel core: never gated (conversations, mail, auth, status, the SPA, OAuth and MCP, the stream, the extension token).
  | 'kernel'
  // An erasure duty: it runs while an app is off.
  | 'keeping'
  // Not in the code yet: its PR must replace this with a real class.
  | 'pending';

const CLASSES: Record<string, { app: string; gate: Gate; why: string }> = {
  '/healthz': { app: 'kernel', gate: 'kernel', why: 'liveness' },
  '/readyz': { app: 'kernel', gate: 'kernel', why: 'readiness' },
  '/version': { app: 'kernel', gate: 'kernel', why: 'build id' },
  '/api/config': { app: 'kernel', gate: 'kernel', why: 'SPA config' },
  '/status': { app: 'kernel', gate: 'kernel', why: 'status page' },
  '/auth-templates/:name': { app: 'kernel', gate: 'kernel', why: 'GoTrue auth email templates' },
  '/auth/v1/*': { app: 'kernel', gate: 'kernel', why: 'sign-in proxy' },
  '/webhooks/mail/:provider': { app: 'kernel', gate: 'kernel', why: 'mail delivery events' },
  '/api/inbound/email': { app: 'kernel', gate: 'kernel', why: 'inbound mail' },
  '/api/bank-feed/:provider/webhook': { app: 'finance', gate: 'dropped', why: 'ludy_finance.bank_feed_notice_claim drops the notice of an org whose Finance is off' },
  '/api/bank-feed/:provider/webhook/:hookKey': { app: 'finance', gate: 'sql', why: 'ludy_finance.bank_feed_hook_lookup and bank_feed_hook_put_notice ask org_app_on for finance, so a notice of an org whose Finance is off is answered like an unknown key (404) and stored nowhere' },
  '/api/marketplace/:adapter/webhook/:hookKey': { app: 'finance', gate: 'sql', why: 'ludy_finance.marketplace_hook_lookup and marketplace_hook_put_notice ask org_app_on for finance, so a push of an org whose Finance is off is answered like an unknown key (404) and stored nowhere' },
  '/api/marketplace/:adapter/webhook': { app: 'finance', gate: 'sql', why: 'ludy_finance.marketplace_app_push_put asks org_app_on for finance, so a push of an org whose Finance is off is not stored (#5491)' },
  '/api/webhooks/misa-amis': { app: 'finance', gate: 'dropped', why: 'the worker relay finds the org through ludy_finance.misa_amis_callback_claim, which asks org_app_on for finance, so the result of an org whose Finance is off is acknowledged (200) and dropped' },
  '/api/ads/meta/data-deletion': { app: 'ads', gate: 'keeping', why: 'a platform erasure request is a duty that outlives the app switch' },
  '/api/channels/zalo/webhook': { app: 'kernel', gate: 'kernel', why: 'conversation core' },
  '/api/channels/telegram/webhook/:hook': { app: 'kernel', gate: 'kernel', why: 'conversation core' },
  '/api/channels/facebook/webhook': { app: 'kernel', gate: 'kernel', why: 'conversation core' },
  '/api/channels/whatsapp/webhook': { app: 'kernel', gate: 'kernel', why: 'conversation core' },
  '/api/extension/token': { app: 'kernel', gate: 'kernel', why: 'one-time code exchange; the extension calls into Meetings are gated by the runtime' },
  '/api/meeting-platform/zoom/webhook': { app: 'meetings', gate: 'sql', why: 'C3 doorbell (#3175): meeting_platform_ring asks org_app_on for meetings, so a notice of an org whose Meetings is off is answered 200 and rings nothing' },
  '/api/meetings/:id/video/stream': { app: 'meetings', gate: 'runtime', why: 'meetings.meeting.media_meta is gated; any 4xx is the bad-ticket answer' },
  '/api/stream': { app: 'kernel', gate: 'kernel', why: 'the event stream, opened with a ticket after the session check (its per-app filter is in the stream)' },
  '/api/review/view': { app: 'social', gate: 'sql', why: 'review_link_by_token' },
  '/api/review/media': { app: 'social', gate: 'sql', why: 'review_link_by_token' },
  '/api/review/file': { app: 'social', gate: 'sql', why: 'review_link_by_token' },
  '/api/review/answer': { app: 'social', gate: 'sql', why: 'review_link_by_token: a write of the visitor is refused as for a revoked link' },
  '/api/quote/view': { app: 'crm', gate: 'sql', why: 'quote_link_view' },
  '/api/minutes/view': { app: 'meetings', gate: 'sql', why: 'minutes_link_view asks org_app_on for meetings; before it runs, minutesView calls publicPageAllowed in TypeScript (ludy_meetings.public_page_org, then the ADR-0053 billing entitlement via runtime.appEntitled), so an org whose Meetings is off or not entitled is answered like an unknown link (404) and no view is counted (#5851)' },
  '/api/quote/logo': { app: 'crm', gate: 'sql', why: 'quote_link_logo' },
  '/api/quote/accept': { app: 'crm', gate: 'sql', why: 'quote_link_accept (#9750): publicPageAllowed + ludy_crm.quote_link_accept enforces org_app_on and entitlement with opaque 404' },
  '/api/quote/decline': { app: 'crm', gate: 'sql', why: 'quote_link_decline (#11935, graduated from Step 0 #11943): publicPageAllowed + ludy_crm.quote_link_decline enforces org_app_on and entitlement with uniform opaque 404' },
  '/api/report/view': { app: 'social', gate: 'sql', why: 'report_link_view' },
  '/cal/:file': { app: 'social+crm+notes+projects', gate: 'sql', why: 'calendar_feed_events (social), booking_feed_events (crm), todo_feed_events (notes), and project_calendar_feed_events (projects, #9409)' },
  '/l/:code': { app: 'social', gate: 'sql', why: 'short_link_hit: no hit is counted for an off org' },
  '/b/:slug': { app: 'social', gate: 'sql', why: 'bio_page_view' },
  '/b/:slug/go/:target': { app: 'social', gate: 'sql', why: 'bio_page_go: no click is counted for an off org' },
  '/b/:slug/img/:file': { app: 'social', gate: 'sql', why: 'bio_page_file' },
  '/b/:slug/inquiry': { app: 'social', gate: 'sql', why: '#6828 (bio_page_inquiry_submit gates org_app_on + entitlement + published + inquiry_enabled -> opaque 404)' },
  '/api/booking/:org/:type': { app: 'crm', gate: 'sql', why: 'booking_event_type and booking_manage_find cover the page, the request, the status and the manage link' },
  '/assets/*': { app: 'kernel', gate: 'kernel', why: 'SPA static files' },
  '/favicon.svg': { app: 'kernel', gate: 'kernel', why: 'SPA icon' },
  '/*': { app: 'kernel', gate: 'kernel', why: 'SPA shell' },
  '/.well-known/oauth-protected-resource': { app: 'kernel', gate: 'kernel', why: 'OAuth metadata (#9026 root RFC 9728 alias)' },
  '/.well-known/oauth-protected-resource/mcp': { app: 'kernel', gate: 'kernel', why: 'OAuth metadata' },
  '/.well-known/oauth-authorization-server': { app: 'kernel', gate: 'kernel', why: 'OAuth metadata' },
  '/.well-known/openid-configuration': { app: 'kernel', gate: 'kernel', why: 'OAuth metadata' },
  '/oauth/*': { app: 'kernel', gate: 'kernel', why: 'authorization server' },
  '/mcp': { app: 'kernel', gate: 'kernel', why: 'MCP endpoint: its calls into an app answer MODULE_OFF from the runtime' },
  // #3324 (eSign): each public route gates via its ludy_sign SECURITY DEFINER resolver (org_app_on + entitlement with opaque 404).
  '/api/sign/view': { app: 'sign', gate: 'sql', why: 'ludy_sign.public_token_resolve + ludy_sign.public_record_view gate org_app_on + entitlement -> 404' },
  '/api/sign/pdf': { app: 'sign', gate: 'sql', why: 'ludy_sign.public_pdf_source gates org_app_on + entitlement -> 404' },
  '/api/sign/otp/request': { app: 'sign', gate: 'sql', why: 'ludy_sign.public_request_otp gates org_app_on + entitlement -> 404' },
  '/api/sign/otp/verify': { app: 'sign', gate: 'sql', why: 'ludy_sign.public_verify_otp gates org_app_on + entitlement -> 404' },
  '/api/sign/submit': { app: 'sign', gate: 'sql', why: 'ludy_sign.public_submit gates org_app_on + entitlement -> 404' },
  '/api/sign/decline': { app: 'sign', gate: 'sql', why: 'ludy_sign.public_decline gates org_app_on + entitlement -> 404' },
  '/api/sign/delegate': { app: 'sign', gate: 'sql', why: 'ludy_sign.public_delegate gates org_app_on + entitlement -> 404' },
  '/api/sign/attachment': { app: 'sign', gate: 'sql', why: 'ludy_sign.public_attachment_preflight + ludy_sign.public_record_attachment gate org_app_on + entitlement -> 404' },
  '/api/sign/verify': { app: 'sign', gate: 'sql', why: 'ludy_sign.public_verify_certificate gates org_app_on + entitlement -> 404' },
  // #3551 (eSign Slice 2a A1): each direct signing link route gates via its ludy_sign.public_direct_* SECURITY DEFINER procedure (org_app_on + entitlement -> 404).
  '/api/sign/direct/view': { app: 'sign', gate: 'sql', why: 'ludy_sign.public_direct_resolve gates org_app_on + entitlement -> 404' },
  '/api/sign/direct/pdf': { app: 'sign', gate: 'sql', why: 'ludy_sign.public_direct_pdf_source gates org_app_on + entitlement -> 404' },
  '/api/sign/direct/otp/request': { app: 'sign', gate: 'sql', why: 'ludy_sign.public_direct_request_otp gates org_app_on + entitlement -> 404' },
  '/api/sign/direct/otp/verify': { app: 'sign', gate: 'sql', why: 'ludy_sign.public_direct_verify_otp gates org_app_on + entitlement -> 404' },
  '/api/sign/direct/start': { app: 'sign', gate: 'sql', why: 'ludy_sign.public_direct_start gates org_app_on + entitlement -> 404' },
  '/api/sign/public-hub/:orgSlug': { app: 'sign', gate: 'sql', why: 'ludy_sign.public_hub_* definers gate org_app_on + entitlement -> 404' },
  '/api/sign/passcode-verify': { app: 'sign', gate: 'sql', why: 'ludy_sign.public_verify_passcode gates org_app_on + entitlement -> 404' },
  // #4398 / #4399 (Projects Public Roadmap, ADR-0057): Slice 1 (#4399) moves each route from 'pending' to 'sql' (ludy_projects.public_roadmap_* definers gate org_app_on + entitlement + board.enabled -> opaque 404).
  '/api/projects/public-roadmap/:orgSlug/:boardSlug': { app: 'projects', gate: 'sql', why: '#4399 (ADR-0057 public roadmap view gated in SQL via ludy_projects.public_roadmap_view + org_app_on + entitlement -> 404)' },
  '/api/projects/public-roadmap/:orgSlug/:boardSlug/otp/request': { app: 'projects', gate: 'sql', why: '#4399 (ADR-0057 public roadmap OTP request gated in SQL via ludy_projects.public_roadmap_* + org_app_on + entitlement -> 404)' },
  '/api/projects/public-roadmap/:orgSlug/:boardSlug/otp/verify': { app: 'projects', gate: 'sql', why: '#4399 (ADR-0057 public roadmap OTP verify gated in SQL via ludy_projects.public_roadmap_* + org_app_on + entitlement -> 404)' },
  '/api/projects/public-roadmap/:orgSlug/:boardSlug/ideas': { app: 'projects', gate: 'sql', why: '#4399 (ADR-0057 public roadmap idea submission gated in SQL via ludy_projects.public_roadmap_* + org_app_on + entitlement -> 404)' },
  '/api/projects/public-roadmap/:orgSlug/:boardSlug/votes': { app: 'projects', gate: 'sql', why: '#4399 (ADR-0057 public roadmap vote/unsubscribe gated in SQL via ludy_projects.public_roadmap_* + org_app_on + entitlement -> 404)' },
  // #4438 / #4441 (eSign Slice 5c): each external /api/v1/sign/* route gates via its ludy_sign.api_key_* SECURITY DEFINER procedure (org_app_on + entitlement -> opaque 404).
  '/api/v1/sign/envelopes': { app: 'sign', gate: 'sql', why: 'ludy_sign.api_key_authenticate + ludy_sign.api_key_envelopes_list gate org_app_on + entitlement -> 404' },
  '/api/v1/sign/envelopes/:id': { app: 'sign', gate: 'sql', why: 'ludy_sign.api_key_authenticate + ludy_sign.api_key_envelope_get gate org_app_on + entitlement -> 404' },
  '/api/v1/sign/envelopes/:id/sealed': { app: 'sign', gate: 'sql', why: 'ludy_sign.api_key_authenticate + ludy_sign.api_key_envelope_file_source gate org_app_on + entitlement -> 404' },
  '/api/v1/sign/envelopes/:id/certificate': { app: 'sign', gate: 'sql', why: 'ludy_sign.api_key_authenticate + ludy_sign.api_key_envelope_file_source gate org_app_on + entitlement -> 404' },
  '/api/v1/sign/templates': { app: 'sign', gate: 'sql', why: 'ludy_sign.api_key_authenticate + ludy_sign.api_key_templates_list gate org_app_on + entitlement -> 404' },
  '/api/v1/sign/envelopes/from-template': { app: 'sign', gate: 'sql', why: 'ludy_sign.api_key_authenticate + ludy_sign.api_key_create_draft_from_template gate org_app_on + entitlement -> 404' },
  // #4723 (eSign Slice 6d): ludy_sign.public_deposit_qr_source and public_record_deposit_notice enforce org_app_on + entitlement -> opaque 404.
  '/api/sign/deposit-qr': { app: 'sign', gate: 'sql', why: 'ludy_sign.public_deposit_qr_source checks org_app_on + entitlement -> 404 (#4723)' },
  '/api/sign/deposit-notice': { app: 'sign', gate: 'sql', why: 'ludy_sign.public_record_deposit_notice checks org_app_on + entitlement -> 404 (#4723)' },
  // #5158 Slice 1 (Projects GitHub Integration, ADR-0060): App webhook drops off/unentitled orgs in worker; PAT :hookKey gates via definer + entitlement -> opaque 404.
  '/api/projects/github/webhook': { app: 'projects', gate: 'dropped', why: 'GitHub App webhook verifies raw-byte HMAC first and drops off/unentitled orgs in the worker handler (#5158)' },
  '/api/projects/github/webhook/:hookKey': { app: 'projects', gate: 'sql', why: 'ludy_projects.github_webhook_hook_find + runtime.appOn gate org_app_on + entitlement -> opaque 404 (#5158)' },
  // #7030 / #7031 (Wave 15B Slice 1): GitLab and Bitbucket per-connection webhook receivers gated via github_webhook_hook_find + runtime.appOn + entitlement -> opaque 404.
  '/api/projects/gitlab/webhook/:hookKey': { app: 'projects', gate: 'sql', why: 'ludy_projects.github_webhook_hook_find + runtime.appOn gate org_app_on + entitlement -> opaque 404 (#7031)' },
  '/api/projects/bitbucket/webhook/:hookKey': { app: 'projects', gate: 'sql', why: 'ludy_projects.github_webhook_hook_find + runtime.appOn gate org_app_on + entitlement -> opaque 404 (#7031)' },
  // #5383 (HR Stage 7F, opt-in public careers portal): HR public careers definers gate org_app_on + entitlement -> opaque 404.
  '/api/hr/careers/:orgSlug': { app: 'hr', gate: 'sql', why: '#5383 Stage 7F (ludy_hr.public_careers_list_openings gates org_app_on + entitlement -> opaque 404)' },
  '/api/hr/careers/:orgSlug/:openingId/apply': { app: 'hr', gate: 'sql', why: '#5383 Stage 7F (ludy_hr.public_careers_resolve_opening + public_careers_submit_application gate org_app_on + entitlement -> opaque 404)' },
  // #2603 / #5892 Step 0 (Projects Client Portals, ADR-0062): Slice 1 (#5893) moved /view to 'sql'; Slice 2 (#5894) moves /otp/* and /feedback to 'sql'.
  '/api/projects/portal/view': { app: 'projects', gate: 'sql', why: '#5893 (ADR-0062 client portal view gated in SQL via ludy_projects.public_page_org + runtime.appEntitled + portal_link_view -> 404)' },
  '/api/projects/portal/otp/request': { app: 'projects', gate: 'sql', why: '#5894 (ADR-0062 client portal OTP request gated in SQL via ludy_projects.public_page_org + runtime.appEntitled + portal_otp_request -> 404)' },
  '/api/projects/portal/otp/verify': { app: 'projects', gate: 'sql', why: '#5894 (ADR-0062 client portal OTP verify gated in SQL via ludy_projects.public_page_org + runtime.appEntitled + portal_otp_verify -> 404)' },
  '/api/projects/portal/feedback': { app: 'projects', gate: 'sql', why: '#5894 (ADR-0062 client portal feedback gated in SQL via ludy_projects.public_page_org + runtime.appEntitled + portal_feedback_submit -> 404)' },
  // #6012 (HR Stage 9D S9-4, 1-time candidate interview slot picker): public_interview_booking_* definers + edge entitlement gate -> opaque 404.
  '/api/hr/interview-booking/view': { app: 'hr', gate: 'sql', why: '#6012 Stage 9D S9-4 (ludy_hr.public_interview_booking_resolve + public_interview_booking_view gate org_app_on + entitlement -> opaque 404)' },
  '/api/hr/interview-booking/book': { app: 'hr', gate: 'sql', why: '#6012 Stage 9D S9-4 (ludy_hr.public_interview_booking_resolve + public_interview_booking_consume gate org_app_on + entitlement -> opaque 404)' },
  // #7793 / #7795 (HR Stage 17B, public pre-boarding portal): gated via public_preboarding_* definers + edge entitlement gate -> opaque 404.
  '/api/hr/preboarding/view': { app: 'hr', gate: 'sql', why: '#7793 / #7795 Stage 17B (ludy_hr.public_preboarding_resolve_org + public_preboarding_view + org_app_on + entitlement -> opaque 404)' },
  '/api/hr/preboarding/submit': { app: 'hr', gate: 'sql', why: '#7793 / #7795 Stage 17B (ludy_hr.public_preboarding_resolve_org + public_preboarding_submit + org_app_on + entitlement -> opaque 404)' },
  '/api/hr/preboarding/ocr-id': { app: 'hr', gate: 'sql', why: '#7793 / #7795 Stage 17B (ludy_hr.public_preboarding_resolve_org + org_app_on + entitlement -> opaque 404)' },
  '/api/bot/exchange': { app: 'meetings', gate: 'sql', why: '#6081 (L4b-3, ADR-0052 meeting bot grant exchange; 404 while MEETINGS_BOT is off, ludy_meetings.bot_grant_exchange checks org_app_on before spending + auth-bot.ts enforces entitledTo(meetings) before issuing the token, and the session is gated again by the runtime when meetings.bot.chunk runs)' },
  '/api/bot/chunk': { app: 'meetings', gate: 'sql', why: '#6081 (L4b-3, ADR-0052 meeting bot audio piece; 404 while MEETINGS_BOT is off, ludy_meetings.bot_session_verify checks org_app_on + auth-bot.ts enforces entitledTo(meetings), and meetings.bot.chunk is a Meetings command gated by runtime MODULE_OFF and bot_session_use org_app_on)' },
  // #6022 Slice 7c-2 (eSign Wave 2): /api/sign/comment gated in SQL via ludy_sign.public_add_comment + org_app_on + entitlement -> opaque 404.
  '/api/sign/comment': { app: 'sign', gate: 'sql', why: '#6022 Slice 7c-2 (eSign public clause Q&A comment; gated in SQL via ludy_sign.public_add_comment + org_app_on + entitlement -> opaque 404)' },
  // #541 (Email E4): sandboxed HTML preview route; ticket is minted behind authenticate(), and GET re-checks session + runtime email.template.preview_html MODULE_OFF gate.
  '/api/email/preview': { app: 'email', gate: 'runtime', why: '#541 Email E4 (ticket-authenticated sandboxed template preview; ticket minted behind authenticate() and GET re-checks session + runtime email.template.preview_html MODULE_OFF gate)' },
  // #542 (Email E5): hosted signup form and double opt-in confirmation gated via publicPageAllowed + ludy_email.public_page_org + signup_form_* -> opaque 404.
  '/-/f/:form': { app: 'email', gate: 'sql', why: '#542 Email E5 (hosted signup form gated via publicPageAllowed + ludy_email.public_page_org + signup_form_view/submit -> opaque 404)' },
  '/-/f/confirm/:token': { app: 'email', gate: 'sql', why: '#542 Email E5 (double opt-in confirmation gated via publicPageAllowed + ludy_email.public_page_org + signup_form_confirm -> opaque 404)' },
  // #543 (Email E6): one-click unsubscribe (RFC 8058) and preference page gated via publicPageAllowed + ludy_email.public_page_org + unsubscribe_* -> generic page, no mutation.
  '/-/u/:token': { app: 'email', gate: 'sql', why: '#543 Email E6 (one-click unsubscribe and preference page gated via publicPageAllowed + ludy_email.public_page_org + unsubscribe_* -> generic page)' },
  // #545 (Email E8): campaign click-count and safe-redirect endpoint gated via publicPageAllowed + ludy_email.public_page_org + campaign_click_resolve -> opaque 404.
  '/-/c/:token': { app: 'email', gate: 'sql', why: '#545 Email E8 (campaign click count and safe redirect gated via publicPageAllowed + ludy_email.public_page_org + campaign_click_resolve -> opaque 404)' },
  // #8037 (ADR-0068 Step 2, Refs #8026): optional signed external OIDC org sync webhook port (kernel-level, 404 when off or unconfigured).
  '/api/internal/external-org/webhook': { app: 'kernel', gate: 'kernel', why: '#8037 (ADR-0068 Step 2: optional signed external org sync webhook; returns 404 when EXTERNAL_ORG_SYNC_MODE=off or no verifier injected; enforces rate limit, body cap, signature, replay window, and idempotency before kernel.org.sync_external_system)' },
  // #8344 (Wave 17A Slice 2, Refs #8337): public read-only shared org note links and optional email OTP gated via ludy_notes.public_page_org + runtime.appEntitled + note_share_* definers -> opaque 404.
  '/api/notes/share/view': { app: 'notes', gate: 'sql', why: '#8344 (Wave 17A Slice 2 public note share link view gated in SQL via ludy_notes.public_page_org + runtime.appEntitled + note_share_link_view / note_share_link_open -> opaque 404)' },
  '/api/notes/share/otp/request': { app: 'notes', gate: 'sql', why: '#8344 (Wave 17A Slice 2 public note share link OTP request gated in SQL via ludy_notes.public_page_org + runtime.appEntitled + note_share_otp_request -> opaque 404)' },
  '/api/notes/share/otp/verify': { app: 'notes', gate: 'sql', why: '#8344 (Wave 17A Slice 2 public note share link OTP verify gated in SQL via ludy_notes.public_page_org + runtime.appEntitled + note_share_otp_verify -> opaque 404)' },
  // #8342 (Wave 17F Slice 1+2): public shareable intake forms -> triage and Client Portal curated deliverable downloads gated in SQL via ludy_projects.public_page_org + runtime.appEntitled + project_intake_form_* / portal_deliverable_download definers -> opaque 404.
  '/api/projects/intake/view': { app: 'projects', gate: 'sql', why: '#8342 (Wave 17F Slice 1 public intake form view gated in SQL via ludy_projects.public_page_org + runtime.appEntitled + project_intake_form_view -> opaque 404)' },
  '/api/projects/intake/submit': { app: 'projects', gate: 'sql', why: '#8342 (Wave 17F Slice 1 public intake form submit gated in SQL via ludy_projects.public_page_org + runtime.appEntitled + project_intake_form_submit -> opaque 404)' },
  '/api/projects/portal/deliverable/download': { app: 'projects', gate: 'sql', why: '#8342 (Wave 17F Slice 2 Client Portal curated deliverable download gated in SQL via ludy_projects.public_page_org + runtime.appEntitled + portal_deliverable_download -> opaque 404)' },
  // #9027 (Refs #8034): OpenAI Apps / Connectors Directory domain verification challenge route (kernel-level, 404 when unset).
  '/.well-known/openai-apps-challenge': { app: 'kernel', gate: 'kernel', why: '#9027 (OpenAI Apps / Connectors Directory domain verification challenge; returns 200 text/plain when OPENAI_APPS_CHALLENGE_TOKEN is set and 404 when unset, no tenant data)' },
  // #9082 (Email V1 D-2): opt-in campaign open-count pixel endpoint gated via publicPageAllowed + ludy_email.public_page_org + campaign_open_record -> uniform 200 GIF with no state mutation.
  '/-/o/:token': { app: 'email', gate: 'sql', why: '#9082 Email V1 D-2 (opt-in campaign open count pixel gated via publicPageAllowed + ludy_email.public_page_org + campaign_open_record -> uniform 200 GIF without state mutation when off/unentitled)' },
  // #9725 (Wave 4B Step 2-1): public Finance document-request upload link view and upload gated in SQL via ludy_finance.public_page_org + runtime.appEntitled + document_request_public_* definers -> opaque 404.
  '/api/finance/document-request/view': { app: 'finance', gate: 'sql', why: '#9725 (Wave 4B Step 2-1 public document-request upload link view gated in SQL via ludy_finance.public_page_org + runtime.appEntitled + document_request_public_view -> opaque 404)' },
  '/api/finance/document-request/upload': { app: 'finance', gate: 'sql', why: '#9725 (Wave 4B Step 2-1 public document-request upload link file upload gated in SQL via ludy_finance.public_page_org + runtime.appEntitled + document_request_public_preflight -> opaque 404)' },
  // #9888 (Wave 5B-1): public Finance online balance confirmation link view and respond gated in SQL via ludy_finance.public_page_org + runtime.appEntitled + balance_confirmation_public_* definers -> opaque 404.
  '/api/finance/balance-confirm/view': { app: 'finance', gate: 'sql', why: '#9888 (Wave 5B-1: public balance confirmation view gated in SQL via ludy_finance.public_page_org + runtime.appEntitled + balance_confirmation_public_view -> opaque 404)' },
  '/api/finance/balance-confirm/respond': { app: 'finance', gate: 'sql', why: '#9888 (Wave 5B-1: public balance confirmation respond gated in SQL via ludy_finance.public_page_org + runtime.appEntitled + balance_confirmation_public_respond -> opaque 404)' },
  // #9930 (Wave 34B Slice 100): external eSign REST opt-in envelope send gated in SQL via api_key_authenticate + api_key_send_envelope + entitlement -> opaque 404.
  '/api/v1/sign/envelopes/:id/send': { app: 'sign', gate: 'sql', why: '#9930 (Wave 34B Slice 100: ludy_sign.api_key_authenticate + ludy_sign.api_key_send_envelope gate sign:send scope, api_direct_send_enabled = true, org_app_on + entitlement -> opaque 404)' },
  // #9894 (BYO social listening & review webhook, Slice 1 graduated from Step 0 #10002).
  '/api/social/listening/webhook/:hookKey': { app: 'social', gate: 'sql', why: '#9894 (Slice 1: ludy_social.listening_webhook_lookup + listening_webhook_ingest + runtime.appOn + entitledTo gate org_app_on + entitlement -> opaque 404)' },
  // #10095 (HR Stage 38B S38B-2, graduated from Step 0 #10094): paired kiosk HTTP edge gated in SQL + isHrAllowedForOrg -> opaque 404.
  '/api/hr/kiosk/status': { app: 'hr', gate: 'sql', why: '#10095 (S38B-2: ludy_hr.public_kiosk_resolve_device + public_kiosk_touch_device + isHrAllowedForOrg gate org_app_on + entitlement -> opaque 404)' },
  '/api/hr/kiosk/qr': { app: 'hr', gate: 'sql', why: '#10095 (S38B-2: ludy_hr.public_kiosk_resolve_device + public_kiosk_issue_qr + isHrAllowedForOrg gate org_app_on + entitlement -> opaque 404)' },
  '/api/hr/kiosk/punch': { app: 'hr', gate: 'sql', why: '#10095 (S38B-2: ludy_hr.public_kiosk_resolve_device + public_kiosk_pin_lookup/record_failure/punch + isHrAllowedForOrg gate org_app_on + entitlement -> opaque 404)' },
  '/api/hr/kiosk/offline-sync': { app: 'hr', gate: 'sql', why: '#10095 (S38B-2: ludy_hr.public_kiosk_resolve_device + public_kiosk_offline_enqueue + isHrAllowedForOrg gate org_app_on + entitlement -> opaque 404)' },
  // #10250 (Projects Wave 32B Slice 1, graduated from Step 0 #10264): public Client Portal document-request upload gated in SQL + publicPageAllowed -> opaque 404.
  '/api/projects/portal/document-request/upload': { app: 'projects', gate: 'sql', why: '#10250 (Wave 32B Slice 1: ludy_projects.public_page_org + runtime.appEntitled + portal_document_request_preflight / portal_document_request_record_upload gate org_app_on + entitlement -> opaque 404)' },
  // #10368 (External Email API v1 Slice 1, graduated from Step 0 #10378): both routes gate org_app_on('email') + entitledTo('email') -> opaque 404.
  '/api/v1/email/send': { app: 'email', gate: 'sql', why: '#10368 (External Email API v1 transactional send: ludy_kernel.api_key_authenticate + ludy_email.api_v1_* + entitledTo -> opaque 404)' },
  '/api/v1/email/messages/:id': { app: 'email', gate: 'sql', why: '#10368 (External Email API v1 message status: ludy_kernel.api_key_authenticate + ludy_email.api_v1_message_get + entitledTo -> opaque 404)' },
  // #10401 (Projects Wave 33B Slice 1, graduated from Step 0 #10407): public Client Portal scope change order decision gated in SQL + publicPageAllowed -> opaque 404.
  '/api/projects/portal/change-order/decide': { app: 'projects', gate: 'sql', why: '#10401 (Wave 33B Slice 1: ludy_projects.public_page_org + runtime.appEntitled + portal_change_order_decide gate org_app_on + entitlement -> opaque 404)' },
  // #10369 (External Email API v1 Slice 2, graduated from Step 0 #10459): all 4 email:contacts routes gate org_app_on('email') + entitledTo('email') -> opaque 404.
  '/api/v1/email/contacts/upsert': { app: 'email', gate: 'sql', why: '#10369 (External Email API v1 Slice 2: ludy_kernel.api_key_authenticate + ludy_email.api_v1_contact_upsert + entitledTo -> opaque 404)' },
  '/api/v1/email/subscriptions': { app: 'email', gate: 'sql', why: '#10369 (External Email API v1 Slice 2: ludy_kernel.api_key_authenticate + ludy_email.api_v1_subscription_record + entitledTo -> opaque 404)' },
  '/api/v1/email/audiences/:id/members': { app: 'email', gate: 'sql', why: '#10369 (External Email API v1 Slice 2: ludy_kernel.api_key_authenticate + ludy_email.api_v1_audience_members_mutate + entitledTo -> opaque 404)' },
  '/api/v1/email/sequences/:id/enroll': { app: 'email', gate: 'sql', why: '#10369 (External Email API v1 Slice 2: ludy_kernel.api_key_authenticate + ludy_email.api_v1_sequence_enroll + entitledTo -> opaque 404)' },
  // #10619 (Wave 34D Slice 1, graduated from Step 0 #10622): public read-only multi-page Wiki share links and optional email OTP gated in SQL via ludy_notes.public_page_org + runtime.appEntitled + notebook_share_* definers -> opaque 404.
  '/api/notes/wiki/view': { app: 'notes', gate: 'sql', why: '#10619 (Wave 34D Slice 1 public multi-page Wiki share link view gated in SQL via ludy_notes.public_page_org + runtime.appEntitled + notebook_share_link_view / notebook_share_link_open -> opaque 404)' },
  '/api/notes/wiki/otp/request': { app: 'notes', gate: 'sql', why: '#10619 (Wave 34D Slice 1 public multi-page Wiki share link OTP request gated in SQL via ludy_notes.public_page_org + runtime.appEntitled + notebook_share_otp_request -> opaque 404)' },
  '/api/notes/wiki/otp/verify': { app: 'notes', gate: 'sql', why: '#10619 (Wave 34D Slice 1 public multi-page Wiki share link OTP verify gated in SQL via ludy_notes.public_page_org + runtime.appEntitled + notebook_share_otp_verify -> opaque 404)' },
  // #10764 (External Email API v1.2, graduated from Step 0 #10766): all 3 email:read discovery routes gate org_app_on('email') + entitledTo('email') -> opaque 404.
  '/api/v1/email/templates': { app: 'email', gate: 'sql', why: '#10764 (External Email API v1.2: ludy_kernel.api_key_authenticate + ludy_email.api_v1_templates_list + entitledTo -> opaque 404)' },
  '/api/v1/email/templates/:id': { app: 'email', gate: 'sql', why: '#10764 (External Email API v1.2: ludy_kernel.api_key_authenticate + ludy_email.api_v1_template_get + entitledTo -> opaque 404)' },
  '/api/v1/email/domains': { app: 'email', gate: 'sql', why: '#10764 (External Email API v1.2: ludy_kernel.api_key_authenticate + ludy_email.api_v1_domains_list + entitledTo -> opaque 404)' },
  // #10803 (Projects Wave 35A Slice 1, graduated from Step 0 #10807): public Client Portal handover/milestone CSAT submission gated in SQL + publicPageAllowed -> opaque 404.
  '/api/projects/portal/csat': { app: 'projects', gate: 'sql', why: '#10803 (Wave 35A Slice 1: ludy_projects.public_page_org + runtime.appEntitled + portal_csat_submit gate org_app_on + entitlement -> opaque 404)' },
  // #11031 (Projects Wave 36A Slice 1, graduated from Step 0 #10977): public subcontractor work order routes gated in SQL + publicPageAllowed -> opaque 404.
  '/api/projects/work-order/view': { app: 'projects', gate: 'sql', why: '#11031 (Wave 36A Slice 1: ludy_projects.public_page_org + runtime.appEntitled + work_order_public_view gate org_app_on + entitlement -> opaque 404)' },
  '/api/projects/work-order/submit': { app: 'projects', gate: 'sql', why: '#11031 (Wave 36A Slice 1: ludy_projects.public_page_org + runtime.appEntitled + work_order_public_submit gate org_app_on + entitlement -> opaque 404)' },
  '/api/projects/work-order/attachment': { app: 'projects', gate: 'sql', why: '#11031 (Wave 36A Slice 1: ludy_projects.public_page_org + runtime.appEntitled + work_order_public_preflight_attachment / work_order_public_record_attachment gate org_app_on + entitlement -> opaque 404)' },
  // #11080 (graduated from Step 0 #11199): public subcontractor work order pending attachment delete route gated in SQL + publicPageAllowed -> opaque 404.
  '/api/projects/work-order/attachments/:id': { app: 'projects', gate: 'sql', why: '#11080 (graduated from Step 0 #11199: ludy_projects.public_page_org + runtime.appEntitled + work_order_public_delete_attachment gate org_app_on + entitlement -> opaque 404)' },
  // #11285 (Wave 37C Slice 105, graduated from Step 0b #11292): public eSign page engagement telemetry route gated in SQL + resolvePublicToken -> opaque 204/404.
  '/api/public/sign/engagement': { app: 'sign', gate: 'sql', why: '#11285 Wave 37C Slice 105 public page engagement route (resolvePublicToken + ludy_sign.public_record_page_engagement gate org_app_on + entitlement + passcode/OTP -> opaque 204/404)' },
  // #11699 (graduated from Step 0 #11706, Refs #11267, ADR-0070): Accounting Partner Connect RFC 9728 protected resource metadata (static OAuth metadata, kernel core).
  '/.well-known/oauth-protected-resource/partner': { app: 'kernel', gate: 'kernel', why: '#11699 (graduated from Step 0 #11706: static RFC 9728 OAuth protected resource metadata for Accounting Partner Connect; no tenant data)' },
  // #11760 (graduated from Step 0 #11765, Refs #11267, ADR-0070): Accounting Partner Connect Slice 2 /partner/v1/* routes gated via ludy_kernel.partner_grant_verify + ludy_kernel.org_app_on(org_id, 'finance') + runtime.appEntitled -> 403.
  '/partner/v1/org': { app: 'finance', gate: 'sql', why: '#11760 (graduated from Step 0 #11765: ludy_kernel.partner_grant_verify + org_app_on(finance) + runtime.appEntitled -> 403)' },
  '/partner/v1/ledger/trial-balance': { app: 'finance', gate: 'sql', why: '#11760 (graduated from Step 0 #11765: ludy_kernel.partner_grant_verify + org_app_on(finance) + runtime.appEntitled -> 403)' },
  '/partner/v1/vouchers': { app: 'finance', gate: 'sql', why: '#11760 (graduated from Step 0 #11765: ludy_kernel.partner_grant_verify + org_app_on(finance) + runtime.appEntitled -> 403)' },
  '/partner/v1/bank-lines': { app: 'finance', gate: 'sql', why: '#11760 (graduated from Step 0 #11765: ludy_kernel.partner_grant_verify + org_app_on(finance) + runtime.appEntitled -> 403)' },
  '/partner/v1/tax/snapshots': { app: 'finance', gate: 'sql', why: '#11760 (graduated from Step 0 #11765: ludy_kernel.partner_grant_verify + org_app_on(finance) + runtime.appEntitled -> 403)' },
  '/partner/v1/sync/delta': { app: 'finance', gate: 'sql', why: '#11760 (graduated from Step 0 #11765: ludy_kernel.partner_grant_verify + org_app_on(finance) + runtime.appEntitled -> 403)' },
  '/partner/v1/dossiers': { app: 'finance', gate: 'sql', why: '#11760 (graduated from Step 0 #11765: ludy_kernel.partner_grant_verify + org_app_on(finance) + runtime.appEntitled -> 403)' },
  '/partner/v1/document-requests': { app: 'finance', gate: 'sql', why: '#11760 (graduated from Step 0 #11765: ludy_kernel.partner_grant_verify + org_app_on(finance) + runtime.appEntitled -> 403)' },
  '/partner/v1/proposals/journal': { app: 'finance', gate: 'sql', why: '#11760 (graduated from Step 0 #11765: ludy_kernel.partner_grant_verify + org_app_on(finance) + runtime.appEntitled -> 403)' },
  '/partner/v1/proposals/reconciliation': { app: 'finance', gate: 'sql', why: '#11760 (graduated from Step 0 #11765: ludy_kernel.partner_grant_verify + org_app_on(finance) + runtime.appEntitled -> 403)' },
  '/partner/v1/proposals': { app: 'finance', gate: 'sql', why: '#11760 (graduated from Step 0 #11765: ludy_kernel.partner_grant_verify + org_app_on(finance) + runtime.appEntitled -> 403)' },
  // #11757 (graduated from Step 0 #11777): Messenger Pillar 2 incoming webhook ingress gated in SQL + edge entitlement.
  '/api/messenger/webhooks/:hookKey': { app: 'messenger', gate: 'sql', why: '#11757 (ludy_messenger.incoming_webhook_resolve + incoming_webhook_post + handleMessengerIncomingWebhook gate org_app_on + entitlement -> 401)' },
  // #11819 (External Email API v1.3, graduated from Step 0 #11821): all 3 new routes gate org_app_on('email') + entitledTo('email') -> opaque 404.
  '/api/v1/email/send-batch': { app: 'email', gate: 'sql', why: '#11819 (External Email API v1.3, graduated from Step 0 #11821: ludy_kernel.api_key_authenticate + ludy_email.api_v1_resolve_batch_context + ludy_email.api_v1_send_batch + entitledTo -> opaque 404)' },
  '/api/v1/email/messages/:id/cancel': { app: 'email', gate: 'sql', why: '#11819 (External Email API v1.3, graduated from Step 0 #11821: ludy_kernel.api_key_authenticate + ludy_email.api_v1_message_cancel + entitledTo -> opaque 404)' },
  '/api/v1/email/suppressions': { app: 'email', gate: 'sql', why: '#11819 (External Email API v1.3, graduated from Step 0 #11821: ludy_kernel.api_key_authenticate + ludy_email.api_v1_suppressions_list + entitledTo -> opaque 404)' },
  // #11829 (Projects Wave 37C Slice 1, Step 0b #11836): Slice 1 PR moves these 2 portal defect routes from 'pending' to 'sql'.
  '/api/projects/portal/defect': { app: 'projects', gate: 'sql', why: '#11829 (Wave 37C Step 0b #11836: ludy_projects.public_page_org + runtime.appEntitled + portal_defect_submit gate org_app_on + entitlement -> opaque 404)' },
  '/api/projects/portal/defect/photo': { app: 'projects', gate: 'sql', why: '#11829 (Wave 37C Step 0b #11836: ludy_projects.public_page_org + runtime.appEntitled + portal_defect_photo_preflight / portal_defect_photo_commit gate org_app_on + entitlement -> opaque 404)' },
  // #11871 (Wave 38B Slice 108, graduated from Step 0 #11913): public eSign counterparty clause change-request route gated in SQL + resolvePublicToken -> opaque 404.
  '/api/public/sign/change-request': { app: 'sign', gate: 'sql', why: '#11871 Wave 38B Slice 108 public clause change-request route (resolvePublicToken + ludy_sign.public_submit_change_request gate org_app_on + entitlement + passcode/OTP -> opaque 404)' },
  // #11940 (Wave C5b per-org BYO email provider accounts, graduated from Step 0 #11996): per-org signed webhook route gated in SQL + runtime.appOn + entitledTo -> opaque 404.
  '/webhooks/mail/org/:provider/:webhookKey': { app: 'email', gate: 'sql', why: '#11940 (graduated from Step 0 #11996: ludy_email.provider_account_webhook_lookup + ludy_email.provider_event_enqueue + runtime.appOn(..., email) + entitledTo(..., email) gate org_app_on + entitlement -> opaque 404)' },
  // #12078 (Projects Wave 38A Slice 1, graduated from Step 0 #12051): Client Portal visual proofing routes gated in SQL + publicPageAllowed -> opaque 404.
  '/api/projects/portal/proof/file': { app: 'projects', gate: 'sql', why: '#12078 (Wave 38A Slice 1, graduated from Step 0 #12051: ludy_projects.public_page_org + runtime.appEntitled + portal_proof_file gate org_app_on + entitlement -> opaque 404)' },
  '/api/projects/portal/proof/pin': { app: 'projects', gate: 'sql', why: '#12078 (Wave 38A Slice 1, graduated from Step 0 #12051: ludy_projects.public_page_org + runtime.appEntitled + portal_proof_pin_create gate org_app_on + entitlement -> opaque 404)' },
  '/api/projects/portal/proof/decide': { app: 'projects', gate: 'sql', why: '#12078 (Wave 38A Slice 1, graduated from Step 0 #12051: ludy_projects.public_page_org + runtime.appEntitled + portal_proof_decide gate org_app_on + entitlement -> opaque 404)' },
  // #12123 (Wave D3, graduated from Step 0 #12131): public campaign landing page routes gated via publicPageAllowed + SQL definers.
  '/p/:slug': { app: 'social', gate: 'sql', why: '#12123 (Wave D3: ludy_social.public_page_org + runtime.appEntitled + landing_page_view gate org_app_on + entitlement -> opaque 404)' },
  '/p/:slug/submit': { app: 'social', gate: 'sql', why: '#12123 (Wave D3: ludy_social.public_page_org + runtime.appEntitled + landing_page_submit gate org_app_on + entitlement -> opaque 404)' },
  '/p/:slug/img/:file': { app: 'social', gate: 'sql', why: '#12123 (Wave D3: ludy_social.public_page_org + runtime.appEntitled + landing_page_file gate org_app_on + entitlement -> opaque 404)' },
  // #12328 (Projects Wave 39B Slice 1, graduated from Step 0 #12301): Client Portal daily site log photo route gated in SQL + publicPageAllowed -> opaque 404.
  '/api/projects/portal/site-log/photo': { app: 'projects', gate: 'sql', why: '#12328 (Wave 39B Slice 1, graduated from Step 0 #12301: ludy_projects.public_page_org + runtime.appEntitled + portal_site_log_photo_meta gate org_app_on + entitlement -> opaque 404)' },
  // #12307 (Wave E5, graduated from Step 0 #12324): static widget.js is kernel/kernel; the 4 tenant-backed /api/web-chat/* routes gate via publicPageAllowed + SQL definers.
  '/api/web-chat/widget.js': { app: 'kernel', gate: 'kernel', why: '#12307 (Wave E5: static zero-tenant-data embeddable widget script)' },
  '/api/web-chat/config': { app: 'social', gate: 'sql', why: '#12307 (Wave E5: ludy_social.public_page_org + runtime.appEntitled + ludy_kernel.web_chat_widget_public_config gate org_app_on + entitlement -> opaque 404)' },
  '/api/web-chat/sessions': { app: 'social', gate: 'sql', why: '#12307 (Wave E5: ludy_social.public_page_org + runtime.appEntitled + ludy_kernel.web_chat_session_create gate org_app_on + entitlement -> opaque 404)' },
  '/api/web-chat/messages': { app: 'social', gate: 'sql', why: '#12307 (Wave E5: ludy_social.public_page_org + runtime.appEntitled + ludy_kernel.web_chat_message_enqueue / web_chat_messages_poll gate org_app_on + entitlement -> opaque 404)' },
  '/api/web-chat/read': { app: 'social', gate: 'sql', why: '#12307 (Wave E5: ludy_social.public_page_org + runtime.appEntitled + ludy_kernel.web_chat_session_mark_read gate org_app_on + entitlement -> opaque 404)' },
  '/api/web-chat/attachments/:id': { app: 'social', gate: 'sql', why: '#13812 (graduated from Step 0 #13839: publicPageAllowed(social) + ludy_kernel.web_chat_attachment_get gate org_app_on + entitlement + session/conversation binding -> opaque 404)' },
  // #12303 (Wave E1, graduated from Step 0 #12323): public Sales Order tracking and payment routes gated via publicPageAllowed + SQL definers.
  '/api/order/view': { app: 'crm', gate: 'sql', why: '#12303 (Wave E1: ludy_crm.public_page_org(order_link) + runtime.appEntitled + sales_order_link_view gate org_app_on(crm) + entitlement -> opaque 404)' },
  '/api/order/logo': { app: 'crm', gate: 'sql', why: '#12303 (Wave E1: ludy_crm.public_page_org(order_link) + runtime.appEntitled + sales_order_link_logo gate org_app_on(crm) + entitlement -> opaque 404)' },
  // #12389 (Wave F3, graduated from Step 0 #12399): public Unified Customer Self-Service Hub routes gated via publicPageAllowedOrg / publicPageAllowed + SQL definers.
  '/api/customer-portal/view': { app: 'crm', gate: 'sql', why: '#12389 (Wave F3: ludy_crm.public_page_org(customer_portal_link) + runtime.appEntitled + customer_portal_link_view gate org_app_on(crm) + entitlement -> opaque 404)' },
  '/api/customer-portal/logo': { app: 'crm', gate: 'sql', why: '#12389 (Wave F3: ludy_crm.public_page_org(customer_portal_link) + runtime.appEntitled + customer_portal_link_logo gate org_app_on(crm) + entitlement -> opaque 404)' },
  // #12504 (Wave G1, graduated from Step 0 #12533): public landing page mini-catalog checkout and promo preview routes gated via dual-module social+crm org_app_on + entitlement + SQL definers -> opaque 404.
  '/p/:slug/checkout': { app: 'social+crm', gate: 'sql', why: '#12504 (Wave G1, graduated from Step 0 #12533: publicPageAllowed(social) + landingPageCheckoutAllowed(social+crm) + ludy_social.landing_page_checkout gate org_app_on(social) AND org_app_on(crm) + billing entitlements -> opaque 404)' },
  '/p/:slug/promo-check': { app: 'social+crm', gate: 'sql', why: '#12504 (Wave G1, graduated from Step 0 #12533: publicPageAllowed(social) + landingPageCheckoutAllowed(social+crm) + ludy_social.landing_page_promo_preview gate org_app_on(social) AND org_app_on(crm) + billing entitlements -> opaque 404)' },
  // #12849 (Wave I5, graduated from Step 0 #12884): public restock waitlist form of a sold-out mini-catalog item gated via dual-module social+crm org_app_on + entitlement + SQL definer -> opaque 404.
  '/p/:slug/restock-waitlist': { app: 'social+crm', gate: 'sql', why: '#12849 (Wave I5, graduated from Step 0 #12884: publicPageAllowed(social) + landingPageCheckoutAllowed(social+crm) + ludy_social.landing_page_restock_waitlist_join gate org_app_on(social) AND org_app_on(crm) + billing entitlements -> opaque 404)' },
  // #12508 (Wave G4, graduated from Step 0 #12532): public post-order/post-booking CSAT feedback link and Customer Hub feedback submission routes gated via publicPageAllowed + SQL definers.
  '/api/feedback/view': { app: 'crm', gate: 'sql', why: '#12508 (Wave G4: ludy_crm.public_page_org(feedback_link) + runtime.appEntitled + feedback_link_view gate org_app_on(crm) + entitlement -> opaque 404)' },
  '/api/feedback/submit': { app: 'crm', gate: 'sql', why: '#12508 (Wave G4: ludy_crm.public_page_org(feedback_link) + runtime.appEntitled + feedback_link_submit gate org_app_on(crm) + entitlement -> opaque 404)' },
  '/api/customer-portal/feedback': { app: 'crm', gate: 'sql', why: '#12508 (Wave G4: ludy_crm.public_page_org(customer_portal_link) + runtime.appEntitled + customer_portal_feedback_submit gate org_app_on(crm) + entitlement -> opaque 404)' },
  // #12631 (Wave H5, graduated from Step 0 #12635): public Sales Order page and Customer Hub self-service return/exchange/warranty claim routes gated via publicPageAllowed + SQL definers.
  '/api/order/return-claim': { app: 'crm', gate: 'sql', why: '#12631 (Wave H5: ludy_crm.public_page_org(order_link) + runtime.appEntitled + order_return_claim_submit gate org_app_on(crm) + entitlement -> opaque 404)' },
  '/api/customer-portal/return-claim': { app: 'crm', gate: 'sql', why: '#12631 (Wave H5: ludy_crm.public_page_org(customer_portal_link) + runtime.appEntitled + customer_portal_return_claim_submit gate org_app_on(crm) + entitlement -> opaque 404)' },
  // #12630 (Wave H4, graduated from Step 0 #12636): public offline-to-online campaign QR redirect route gated via publicPageAllowedOrg + SQL definer.
  '/q/:code': { app: 'social', gate: 'sql', why: '#12630 (Wave H4: ludy_social.public_page_org(campaign_qr) + runtime.appEntitled + campaign_qr_resolve gate org_app_on(social) and crm entitlement for booking_page targets -> opaque 404)' },
  // #12629 (Wave H3, graduated from Step 0 #12638): public digital gift card and prepaid store credit balance view gated via publicPageAllowed + SQL definer.
  '/api/gift-card/view': { app: 'crm', gate: 'sql', why: '#12629 (Wave H3: ludy_crm.public_page_org(gift_card_link) + runtime.appEntitled + gift_card_link_view gate org_app_on(crm) + entitlement -> opaque 404)' },
  // #12908 (Wave 25-1, graduated from Step 0 #12907): Tingee live payment collection webhook (:hookKey) and sandbox-only (:orgId) routes.
  '/api/payment-collection/:provider/webhook/:hookKey': { app: 'finance', gate: 'sql', why: '#12908 (Wave 25-1: ludy_finance.payment_collection_hook_lookup + payment_collection_hook_put_notice gate org_app_on(finance) -> opaque 404)' },
  '/api/payment-collection/:provider/webhook/:orgId': { app: 'finance', gate: 'dropped', why: '#12908 (Wave 25-1: sandbox-only payment collection webhook route, dev/tests only; drops with 404 when sandbox hooks are off or finance module is off)' },
  // #12946 (Wave 26-1, graduated from Step 0 #12945, docs/plan/tingee-disbursement.md): Tingee supplier batch payout signed webhook (:hookKey).
  '/api/payment-disbursement/:provider/webhook/:hookKey': { app: 'finance', gate: 'sql', why: '#12946 (graduated from #12945: ludy_finance.disbursement_hook_lookup + disbursement_hook_put_notice gate org_app_on(finance) -> opaque 404)' },
  // #12738 (Slice 1D, graduated from Step 0 #13029): optional signed internal billing cache-invalidation route (kernel-level, 404 when unset).
  '/api/internal/billing/invalidate': { app: 'kernel', gate: 'kernel', why: '#12738 (Slice 1D, graduated from Step 0 #13029: optional signed internal billing cache-invalidation route; returns opaque 404 when BILLING_ENTITLEMENTS_URL is unset; enforces rate limit, 4 KB cap, active/previous kid HMAC-SHA256, +-300s replay window, and canonical UUID orgId before PG NOTIFY ludy_billing_invalidate)' },
  // #13145 (Projects Wave 45B Slice 1, graduated from Step 0 #13133): Client Portal RFI & Submittal sign-off decision route.
  '/api/projects/portal/rfi-submittal/decide': { app: 'projects', gate: 'sql', why: '#13145 (Wave 45B Slice 1, graduated from Step 0 #13133: ludy_projects.public_page_org(portal_link) + runtime.appEntitled + portal_rfi_submittal_decide gate org_app_on(projects) + entitlement -> opaque 404)' },
  // #13286 (graduated from Step 0 #13291): dual-domain OAuth callback return-origin lookup route (kernel-level, zero PII).
  '/api/channels/oauth/return-origin': { app: 'kernel', gate: 'kernel', why: '#13286 (graduated from Step 0 #13291: dual-domain OAuth callback return-origin lookup; POST-only, 1 KB body cap, 60/min per-IP rate limit, Cache-Control: no-store, SHA-256 lookup against dedicated ChannelOAuthAttempt record in ludy_kernel.oauth_record, strict appOrigins(config) re-validation, zero PII)' },
  // #13306 (Help Center Slice 1, graduated from Step 0 #13309): public FAQ portal list, article view, and helpfulness vote routes gated via publicPageAllowed + SQL definers.
  '/api/help-center/:orgSlug': { app: 'crm', gate: 'sql', why: '#13306 (Help Center Slice 1, graduated from Step 0 #13309: ludy_crm.public_page_org(help_center) + runtime.appEntitled(crm) + ludy_crm.help_center_public_list -> opaque 404)' },
  '/api/help-center/:orgSlug/articles/:articleSlug': { app: 'crm', gate: 'sql', why: '#13306 (Help Center Slice 1, graduated from Step 0 #13309: ludy_crm.public_page_org(help_center) + runtime.appEntitled(crm) + ludy_crm.help_center_public_article -> opaque 404)' },
  '/api/help-center/:orgSlug/articles/:articleSlug/vote': { app: 'crm', gate: 'sql', why: '#13306 (Help Center Slice 1, graduated from Step 0 #13309: ludy_crm.public_page_org(help_center) + runtime.appEntitled(crm) + ludy_crm.help_article_public_vote -> opaque 404)' },
  // #13308 (Help Center Slice 3, graduated from Step 0 #13342): public website escalation inquiry route gated via publicPageAllowed + SQL definer.
  '/api/help-center/:orgSlug/inquiry': { app: 'crm', gate: 'sql', why: '#13308 (Help Center Slice 3, graduated from Step 0 #13342: ludy_crm.public_page_org(help_center) + runtime.appEntitled(crm) + ludy_crm.help_center_public_inquiry_submit -> opaque 404)' },
  // #13487 (Ludy Mail Slice 2b, graduated from Step 0 #13404, ADR-0071): ticket-authenticated sandboxed HTML email preview route; ticket is minted behind authenticate(), and GET re-checks active session + runtime mail.message.preview_source MODULE_OFF gate.
  '/api/mail/message-preview': { app: 'mail', gate: 'runtime', why: '#13487 (Ludy Mail Slice 2b, graduated from Step 0 #13404: ticket-authenticated sandboxed HTML email preview; ticket minted behind authenticate() and GET re-checks active session + runtime mail.message.preview_source MODULE_OFF gate)' },
  // #13453 (Social external REST API v1, graduated from Step 0 #13462): each /api/v1/social/* route gates via ludy_social.api_key_* SECURITY DEFINER procedures (org_app_on + entitlement -> opaque 404).
  '/api/v1/social/channels': { app: 'social', gate: 'sql', why: '#13453 (graduated from Step 0 #13462: ludy_social.api_key_authenticate + ludy_social.api_key_channels_list + entitledTo -> opaque 404)' },
  '/api/v1/social/channel-sets': { app: 'social', gate: 'sql', why: '#13453 (graduated from Step 0 #13462: ludy_social.api_key_authenticate + ludy_social.api_key_channel_sets_list + entitledTo -> opaque 404)' },
  '/api/v1/social/media': { app: 'social', gate: 'sql', why: '#13453 (graduated from Step 0 #13462: ludy_social.api_key_authenticate + ludy_social.api_key_media_admit + api_key_media_record + entitledTo -> opaque 404)' },
  '/api/v1/social/posts': { app: 'social', gate: 'sql', why: '#13453 (graduated from Step 0 #13462: ludy_social.api_key_authenticate + ludy_social.api_key_post_preflight + api_key_post_create + entitledTo -> opaque 404)' },
  '/api/v1/social/posts/:id': { app: 'social', gate: 'sql', why: '#13453 (graduated from Step 0 #13462: ludy_social.api_key_authenticate + ludy_social.api_key_post_get + entitledTo -> opaque 404)' },
};

// The paths of the two lists of route-coverage.test.ts: a key at the start of a line inside `const PUBLIC` or `const PENDING`. A line at the key indent that
// is not a single-quoted path key (a double-quoted or computed key) would escape classification, so it fails here instead.
function publicLists(): { paths: string[]; pending: string[] } {
  const source = readFileSync(new URL('./route-coverage.test.ts', import.meta.url), 'utf8');
  const lists: Record<string, string[]> = { PUBLIC: [], PENDING: [] };
  for (const name of ['PUBLIC', 'PENDING']) {
    const start = source.indexOf(`const ${name}: Record<string, string> = {`);
    expect(start, name).toBeGreaterThan(-1);
    const end = source.indexOf('\n};', start);
    const lines = source.slice(start, end).split('\n').slice(1);
    const stray = lines.filter((line) => /^ {2}\S/.test(line) && !/^ {2}'\/[^']*':/.test(line));
    expect(stray, `${name}: a key this test cannot read`).toEqual([]);
    for (const line of lines) {
      const m = /^ {2}'(\/[^']*)':/.exec(line);
      if (m) (lists[name] as string[]).push(m[1] as string);
    }
  }
  return { paths: [...(lists.PUBLIC as string[]), ...(lists.PENDING as string[])], pending: lists.PENDING as string[] };
}
const publicPaths = () => publicLists().paths;

describe('public routes against the per-org app gate (ADR-0053, slice c C2)', () => {
  it('classes every public route, so a new one must say whether it belongs to an app and where its gate is', () => {
    const paths = publicPaths();
    expect(paths.length).toBeGreaterThan(40);
    expect(paths.filter((p) => !Object.hasOwn(CLASSES, p))).toEqual([]);
  });

  it('keeps no class for a route that is gone, so the table cannot go stale', () => {
    const paths = new Set(publicPaths());
    expect(Object.keys(CLASSES).filter((p) => !paths.has(p))).toEqual([]);
  });

  it('gates every route of Social, CRM, Finance, Sign, Projects, HR, Messenger and non-ticket Email in SQL or by dropping, and keeps kernel and pending classes honest', () => {
    const { pending } = publicLists();
    for (const [path, c] of Object.entries(CLASSES)) {
      if (!pending.includes(path) && (['social', 'crm', 'notes', 'social+crm', 'social+crm+notes', 'social+crm+notes+projects', 'finance', 'sign', 'projects', 'hr', 'messenger'].includes(c.app) || (c.app === 'email' && path !== '/api/email/preview'))) {
        expect(['sql', 'dropped'], path).toContain(c.gate);
      }
      // The kernel class belongs to the kernel app and the kernel app to the kernel class: an app's route cannot be filed as kernel.
      expect(c.gate === 'kernel', `${path}: kernel gate and kernel app go together`).toBe(c.app === 'kernel');
      // 'pending' stands only for a route that is still in route-coverage's PENDING list (not in the code yet).
      expect(c.gate === 'pending', `${path}: pending only for a PENDING path`).toBe(pending.includes(path));
      expect(c.why.length, path).toBeGreaterThan(3);
    }
  });
});
