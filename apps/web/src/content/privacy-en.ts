// SPDX-License-Identifier: AGPL-3.0-only
// The privacy policy in English: the twin of privacy-vi.ts, with the same sections, the same lists and the same tables,
// typed from it. The Vietnamese text is the source; keep the two in step (privacy-page.test.ts checks the shape).
import type { PrivacyCopy } from './privacy';
import { N } from './roster';
import { PRIVACY_OPERATOR } from './site';

export const privacyEn: PrivacyCopy = {
  meta: {
    title: 'Privacy policy | Ludy',
    description:
      'What Ludy records, stores, who can read it and how long it is kept when you use the Ludy browser extension, and how Ludy Cloud handles account and ledger data. No selling data, no ads, no tracking.',
  },
  ogTitle: 'Privacy policy',
  crumbLabel: 'Breadcrumb',
  title: 'Privacy policy',
  lead: 'This page explains how Ludy handles data when you use the Ludy browser extension and when you use Ludy Cloud. The extension comes first, because it is the part to read before you press record.',
  versionLine: 'Version 1.8, effective 16 December 2026.',
  reviewNotice: 'This policy is being reviewed and may be updated.',
  contentsTitle: 'Contents',
  sections: [
    {
      id: 'summary',
      title: 'Summary',
      blocks: [
        {
          kind: 'list',
          items: [
            'The extension records only when you press "Start recording" on the meeting tab, after you confirm that everyone taking part was told and agreed.',
            'The store extension connects to Ludy Cloud (sign-in on app.ludy.vn, API requests to api.ludy.vn, and direct media uploads over https to the storage address granted by the server when configured).',
            'The audio and video of each meeting are stored encrypted with their own key. When the retention period ends the key is destroyed and the recording can no longer be read; the text is deleted at its own date.',
            'Ludy does not sell data, run ads, track you, or use data to decide credit or lending.',
            'You can revoke the extension at any time in Ludy, under connected devices.',
          ],
        },
        {
          kind: 'p',
          text: `Ludy is open-source software. Ludy Cloud (app.ludy.vn) is operated by ${PRIVACY_OPERATOR}. Ludy can also run on a company's own server. The organization that records a meeting decides to record and must tell the participants; on Ludy Cloud, Ludy processes that data on the organization's instructions. A company that runs Ludy on its own server is responsible for the data on that server. This page describes the extension and Ludy Cloud, and does not replace that company's own policy.`,
        },
      ],
    },
    {
      id: 'extension',
      title: 'The Ludy browser extension',
      blocks: [
        {
          kind: 'p',
          text: 'The Ludy extension (Chrome and Edge) captures work from your active browser tab into your Ludy workspace: primarily recording the audio of a meeting open in a browser tab together with your microphone (and video only when you tick it) and uploading it when you stop after consent confirmation; and optionally, when your workspace runs Notes and you turn it on, Quick Capture and click-only Web Clipper to save a note or task into Ludy. A meeting recording holds the voices of the participants, and their faces if you record video too. That is personal data.',
        },
        {
          kind: 'table',
          caption: 'What the extension handles',
          head: ['Data', 'When', 'What it is for'],
          rows: [
            ['Audio of the meeting tab and of your microphone', 'Only after you confirm and press "Start recording"', 'To create the meeting recording in Ludy'],
            ['Video of the meeting tab', 'Only when you tick "Record video too" for that meeting', 'To look back at a shared screen'],
            ['The meeting title, how participants were told, your confirmation', 'Before recording', 'To keep the proof that participants were told, with the meeting'],
            ['The extension\'s sign-in token', 'After you sign in to Ludy and allow the extension', 'So Ludy knows the extension works for you, in one organization'],
            ['A device name, for example "Tiện ích Ludy, Chrome trên Windows"', 'When you connect the extension', 'So you can see and revoke the device in Ludy. It holds the browser and the operating system only, never a network address or serial number'],
            ['The Ludy address and the features you turned on', 'When you set the extension up', 'Kept in the extension\'s own storage on your computer'],
            ['Your next meetings from your calendar (title, time, place; at most 5 in the next 30 minutes)', 'Only when you turn on calendar reading in Ludy and allow it once more when you sign in to the extension', 'To show the "Starting soon" card and fill in the meeting title when you click "Record this meeting". The extension only displays this list and does not keep it'],
            ['Audio sent while you record', 'Only when you tick "Live notes" for that meeting', `So ${N.gm} can take notes during the meeting: small pieces of audio go to your Ludy address while you record, without waiting for you to stop; this may use extra transcription minutes`],
            ['Address of the active https tab (https origin and path only, with query parameters and fragments removed)', 'Only when you turn on meeting recording and click "Start recording"', 'Sent once from whichever active https tab you click "Start recording" on to your Ludy server before it checks whether it matches a recognized call, to detect duplicate captures; the server does not keep the address'],
            ['Active meeting tab URL (strictly on the 4 pinned origins for Google Meet, Zoom Web, and Microsoft Teams) and plain-text room title (capped at 200 characters, filtering chat, dialogs, participant lists, navigation, and forms out of the result, zero HTML)', 'Only after you turn on "Record meetings": reads the active meeting URL and browser tab title locally via activeTab when you open the popup; when you also click to grant those 4 meeting origins and scripting, checks only the active tab URL in the background to show a green dot (●) when not recording and filters candidate DOM title elements locally only when you open the popup on a verified call tab (never triggers AI model calls or automatic recording)', 'Shows when you are in a supported call tab and pre-fills the room title when you open the popup. Tab URLs and preview titles are never logged or persisted; only if you confirm consent and press "Start recording" is the meeting title you chose kept locally for that recording (and up to 5 recent meetings per account for 7 days, cleared on sign-out) and sent to Ludy'],
            ['Active page title, http or https address, and selected text or sanitized main page content (Markdown)', 'Only when you turn on Web Clipper inside Notes and click a button in the popup: "Clip & save this page" sends immediately to Ludy, while "Capture into form" fills the draft in the popup on your device until you click Save (manual Quick Capture of a note or task does not read the page)', 'To save a private note into your Ludy workspace when saved. Never runs in the background and refuses internal browser pages'],
          ],
        },
        {
          kind: 'p',
          text: `Outside those opt-in and user-triggered actions (matching the active tab URL in memory strictly against the 4 granted meeting origins to show the green dot badge, reading the active call tab title via activeTab or filtering candidate room-title elements locally when you open the popup on a verified call tab, reading the active https tab origin and path when you click "Start recording", or reading the active http or https page when you turn on Web Clipper and click "Clip & save this page" or "Capture into form"), the extension runs no background DOM scripts, triggers no AI model calls on call detection (inside Ludy, ${N.gm} remains the single conversational Q&A and task-dispatch coworker), never logs or persists tab URLs or preview titles (only a confirmed meeting title kept when starting a recording is saved locally for the recording/recent history and sent to Ludy), and does not read the content, address, title or selected text of any other web page you visit. It does not independently collect or track browsing history, location, financial, payment or health information, and it has no analytics, telemetry or advertising identifier; however, audio or video you choose to record or page text you explicitly choose to clip may contain whatever details appear in that call or page and goes only to your configured Ludy workspace.`,
        },
        { kind: 'p', text: 'The consent step comes before any recording:' },
        {
          kind: 'list',
          items: [
            'Before any recording device is opened, the extension asks you to enter the meeting title, choose how the participants were told (said at the start of the meeting, stated in the invitation, or in writing) and confirm that everyone was told and agreed.',
            'Ludy stores this confirmation with the meeting and refuses audio without it.',
            'The extension records only the tab you have open when you press "Start recording". It does not record other tabs and never starts by itself.',
          ],
        },
        { kind: 'p', text: 'Where the data goes:' },
        {
          kind: 'list',
          items: [
            'The store extension connects only to Ludy Cloud: browser sign-in happens on app.ludy.vn, API requests go to api.ludy.vn, and when Ludy Cloud uses direct object storage, media files upload over https to the single time-limited presigned storage URL granted by api.ludy.vn. The store build has no custom-server address setting and contacts no other address.',
            'A recording that is not uploaded yet stays on your computer, in the extension\'s own storage, and is deleted once the upload is done. If the upload fails it stays until you retry or remove it from the device.',
            'Sign-in happens on the Ludy sign-in page, opened in a normal browser tab (returning to the extension\'s own landing page for app.ludy.vn) or a browser window fallback. The extension never sees your password or the app\'s session.',
            'The extension\'s token is valid for one organization, one member and the features you turned on. It expires after 90 days, stops working at once if you are removed from the organization, and every use leaves a row in the audit log.',
          ],
        },
        { kind: 'p', text: 'The browser permissions the extension asks for, and why:' },
        {
          kind: 'list',
          items: [
            'Storage: keeps the Ludy address, the token, the features you turned on, and your last chosen consent method and minutes template preference (cleared when turning off "Record meetings" or signing out of the last connected account), keeps a recording on the device until it is uploaded, and keeps up to 5 recent uploaded meetings per account for 7 days (cleared on sign-out); never stores tab URLs or preview titles before you press record.',
            'Identity: opens the Ludy sign-in page in the fallback browser window (when a normal browser tab cannot open) so you can sign in and allow the extension.',
            'The address api.ludy.vn (host_permissions): sends recordings, meeting details, and member-clipped notes or tasks to Ludy Cloud, requests upload grants, and gets the list of features; sign-in consent opens app.ludy.vn in a tab (web_accessible_resources allows connected.html for app.ludy.vn only). The extension never asks for broad host permissions across websites (no <all_urls> or arbitrary domains); only api.ludy.vn is requested by default, and the 4 meeting origins below are strictly optional on user opt-in.',
            'Tab capture (tabCapture), offscreen document (offscreen), active tab (activeTab), and scripting (scripting) for Meetings: asked for only on click when you turn on "Record meetings" (or click to enable auto-detect on Meet/Zoom/Teams when upgrading); when you turn it off, tabCapture, offscreen, and the 4 meeting host permissions are given back at once, and activeTab and scripting are given back unless Web Clipper is still turned on. They record the audio of the tab where you pressed record, check the active call URL and tab title via activeTab on popup open, read that active https tab origin and path on Start click to detect duplicate calls, and when both scripting and the 4 meeting origins are granted, filter candidate DOM title elements locally on a verified call tab to return at most one plain-text room title (up to 200 characters, excluding chat, dialogs, participant lists, navigation, forms, and HTML from the result) only when you open the popup.',
            '4 optional meeting host permissions (optional_host_permissions: https://meet.google.com/*, https://*.zoom.us/*, https://teams.microsoft.com/*, https://teams.live.com/*): requested only on explicit click when you turn on "Record meetings" (or enable auto-detect), and revoked immediately when you turn off "Record meetings". Used solely to match the active tab URL in memory to display the green dot (●) toolbar badge when not recording (zero background DOM reading, zero URL logging or storage, zero automatic recording or AI calls) and, with scripting, to read the bounded plain-text room title on explicit popup open.',
            'Active tab (activeTab) and scripting (scripting) for Web Clipper: optional permissions asked for only when you turn on Web Clipper inside Notes; when you turn Web Clipper off, both activeTab and scripting are given back at once if "Record meetings" is also off (otherwise both stay active for Meetings until both features are off). Scripts run once on the active http or https tab when you click "Clip & save this page" or "Capture into form", never in the background.',
          ],
        },
        { kind: 'p', text: 'The extension uses no remote code: all of its code is in the installed package.' },
      ],
    },
    {
      id: 'storage',
      title: 'After the upload: storage',
      blocks: [
        {
          kind: 'list',
          items: [
            'A recording reaches Ludy over an https connection.',
            'The audio and video of each meeting are encrypted (AES-256-GCM) with their own key before they sit in storage. That key is wrapped under the system\'s key. The original upload is deleted once it has been normalized; the normalized audio stays. The transcript, summary, decisions and action items are text in the database and are deleted when their period ends.',
            'Video is kept only when you tick "Record video too". Without the tick the picture is dropped during processing and never stored. Video has its own key, so it can be destroyed earlier than the audio, and never later.',
            'Checking and converting files runs in a separate container with no network and no secrets.',
          ],
        },
      ],
    },
    {
      id: 'readers',
      title: 'Who can read a meeting',
      blocks: [
        {
          kind: 'list',
          items: [
            'Readers: the person who recorded it, and the members named as attendees. The recorder can share the meeting with the whole organization.',
            'Owners and admins see that a meeting exists (date, length, recorder) to manage budgets and retention, but do not read the content of a meeting shared only with its attendees. An owner can delete a meeting to answer a personal-data request without reading it.',
            'Viewers, the AI coworkers of the org chart and the system read nothing from a meeting.',
            'Minutes sent to a member\'s own address: this feature is off by default. When the owner of the organization turns it on and a member sets their own address, the parts of the minutes that member chose (title, summary, decisions, action items) are sent to that address each time they publish the minutes. The transcript, audio, video and attendees\' contact details are never sent. The copy kept for sending is deleted from Ludy as soon as the delivery is done or Ludy stops trying. Ludy cannot take back what was sent to that address, and the settings screen says so before the member saves.',
            `${N.gm}, working for the recorder, reads what the recorder reads, only within the meeting being processed. ${N.gm}'s output (transcript, summary, decisions, action items) is a draft that only the recorder sees, until the recorder publishes it to the readers of the meeting. A draft that is never published expires after 30 days. ${N.gm} does not create tasks, send mail or send notifications from a meeting's content on its own.`,
          ],
        },
      ],
    },
    {
      id: 'transcription',
      title: 'AI transcript and summary',
      blocks: [
        {
          kind: 'list',
          items: [
            'It runs only when your organization has turned it on and the deployment has an AI model configured. With AI off, the recording is still stored and nothing is sent to any AI provider.',
            'When it is on, the transcription provider that the workspace is set to receives the audio in segments (each at most 10 minutes) and a language hint, and nothing else. The provider\'s name and where it processes are a setting of each deployment.',
            'The summary uses the deployment\'s text model: it receives the transcript text, the meeting date and the names of the attendees of that meeting.',
            'A company that runs Ludy on its own server can point transcription at a model on its own machine; then the audio never leaves the company\'s machine.',
            'A provider outside Vietnam is a transfer of data abroad, which the organization must assess itself.',
            'AI output is unverified content. The recorder reviews it and decides whether to publish it.',
          ],
        },
      ],
    },
    {
      id: 'retention',
      title: 'How long it is kept',
      blocks: [
        {
          kind: 'table',
          caption: 'How long a meeting is kept',
          head: ['Data', 'Default', 'What the organization can choose'],
          rows: [
            ['Audio', '30 days after the transcript is ready', 'Deleted right after the transcript, or 7, 30 or 90 days'],
            ['Video (if kept)', '7 days', '7 or 30 days, never longer than the audio'],
            ['Transcript, summary, decisions, action items', '12 months', '3, 12 or 24 months, or until deleted'],
          ],
        },
        {
          kind: 'list',
          items: [
            'An owner or admin changes these settings. A change applies only to meetings recorded afterwards, so the period the participants were told stays true.',
            'If the transcript is never ready (AI off, AI budget spent), the audio and video still get an end date counted from the recording, so no recording waits forever.',
            'When the period ends, or when the meeting is deleted, the encryption key is destroyed. The audio and video can no longer be read at that moment. If the system has to restore an old backup, a meeting that was destroyed is deleted again by the next nightly run or when its deletion record is replayed. The unencrypted upload is removed from staging within one day.',
            'Text (transcript, summary, decisions, action items) is deleted by the nightly job when its period ends, and disappears from database backups when those backups expire.',
            'A task created from an action item is the organization\'s work record: it stays with the text the person confirmed, and its link back to the meeting reads "Meeting deleted".',
            'When an organization is deleted from Ludy, all of its meetings and keys are deleted.',
          ],
        },
      ],
    },
    {
      id: 'rights',
      title: 'Your rights and how to use them',
      blocks: [
        {
          kind: 'list',
          items: [
            'Stop recording: turn off "Record meetings" in the extension to give back the tab recording permission, scripting (when Web Clipper is off), and the 4 optional meeting host permissions, or remove the extension at any time.',
            'Revoke the extension: in Ludy go to Settings, connected devices, and revoke the device. The extension\'s token stops working at once.',
            'Delete a meeting: the recorder deletes their own meeting in Ludy. Deleting destroys the audio key at once. The owner of an organization can delete any meeting of the organization (after a fresh sign-in check) without reading it.',
            'You took part in a meeting but do not use Ludy (a customer, a supplier, a candidate): tell the person who recorded it, or their company. They decide on recording, can stop the recording, and can delete the meeting if you object.',
            'To see, copy, correct or delete your data in an organization\'s books: contact that organization\'s owner or admin in Ludy first, because the organization decides on the processing. Ludy helps the organization carry out your request.',
            'Under Law 91/2025/QH15 on Personal Data Protection you have the right to be informed, to consent or withdraw consent, to see and correct your data, to ask for deletion, to restrict or object to processing, to receive a copy, and to complain, denounce and claim compensation. Some rights are limited where the law requires the data to be kept, for example accounting records.',
          ],
        },
      ],
    },
    {
      id: 'cloud',
      title: 'Ludy Cloud in general',
      blocks: [
        {
          kind: 'p',
          text: `Ludy Cloud (app.ludy.vn) is the Ludy that ${PRIVACY_OPERATOR} operates. This part is a summary and does not replace the extension part above. The policy is written under Law 91/2025/QH15 on Personal Data Protection and Decree 356/2025/NĐ-CP.`,
        },
        {
          kind: 'list',
          items: [
            'Account data: name, email, password (stored only as a hash), two-factor method; and activity such as sign-in times, IP address, browser and an action log. For this data Ludy is the data controller.',
            'Data in an organization\'s books (documents, invoices, bank statements, journal entries, and meetings): the organization decides why it is processed. Ludy is the processor and acts only on the organization\'s instructions.',
            'Google Calendar: only when a member connects their own calendar. By default Ludy reads busy time slots only, not titles or attendees, and every member of the organization sees these busy slots (without any content).',
            'Only when that member turns on "Let Ludy read the names and times of meetings in my calendar" and allows it once more on Google\'s page, Ludy reads from their primary calendar, from 1 day back to 7 days ahead: the meeting name (cut at 200 characters), start and end, time zone, the Google Meet, Zoom or Teams join address, the number of invitees, and keyed HMAC hashes of up to 50 non-self, non-resource invitees\' email addresses (computed in memory during sync to match existing CRM contacts before a meeting; raw email addresses are never stored). Ludy does not store invitees\' email addresses and does not read attendee display names, descriptions or attachments. Only that member can read these rows (owners, admins, other members and the system cannot). They are deleted at once when the member turns the reading off or disconnects the calendar; rows outside that window are cleaned up by a scheduled sweep, and a row linked to a meeting the member recorded is kept with that meeting. A meeting name can contain other people\'s names.',
            'Outlook (Microsoft) calendar: only when a member connects their own calendar. Microsoft offers only a permission that includes event titles, so the grant is at that level from the moment of connecting, and the screen says so; what Ludy reads and keeps is decided by Ludy\'s own code and the member\'s switch. By default Ludy reads and keeps busy time slots only. Only when the member turns on "Let Ludy read the names and times of meetings in my calendar" does Ludy read and keep the meeting name, time, join address (Teams, or a Teams, Zoom or Google Meet link matched solely in memory from the location field without storing room names or street addresses) and number of invitees (Ludy counts the invitees and computes keyed HMAC hashes of up to 50 non-self, non-resource invitees\' email addresses in memory during sync to match existing CRM contacts; raw email addresses are never stored); Ludy does not read invitation bodies or descriptions and never stores attachments or raw location text, in the same window from 1 day back to 7 days ahead, with the same rules on who can read it and on deletion as for Google Calendar above.',
            'Purposes: to provide the service, security (sign-in checks, two-factor, audit log), support and operations, and answering valid requests from public authorities.',
            'Ludy does not sell personal data, does not use your documents or books for advertising, and does not use them to train AI models.',
            'AI with documents: e-invoices in XML are read directly, without AI. PDFs and photos of documents are sent to the deployment\'s AI provider to be read. The result is always checked by rules and approved by a person before it is booked.',
            'Security: data is isolated between organizations at the database level; encryption in transit; two-factor for approving documents; an audit log that cannot be edited; daily backups with restore tests; a limit on sign-in attempts.',
            'When a personal-data breach happens, Ludy tells the competent authority and your organization within 72 hours of discovery at the latest, as the rules require.',
            'Retention: an organization\'s data is kept while the organization uses Ludy. When an organization closes, it exports its data first, and then the data is deleted. Recipient email addresses and subjects in the mail log are deleted after 13 months, keeping only a hash to block sending again to an address that refused. The audit log is kept with the organization\'s books, because it is the proof of who approved what. The organization keeps its documents and accounting books for as long as the Law on Accounting requires, using its own export.',
          ],
        },
      ],
    },
    {
      id: 'mcp',
      title: 'Connected AI apps (MCP / OAuth 2.1)',
      blocks: [
        {
          kind: 'p',
          text: 'An organization owner or admin can optionally connect an external AI app (such as Claude or ChatGPT) to Ludy through the remote MCP endpoint (POST /mcp) guarded by OAuth 2.1 with mandatory PKCE. Core Ludy works in full without any connected AI app.',
        },
        {
          kind: 'p',
          text: 'External data transfer notice: when you authorize an external AI app, the business and contact data returned by MCP tools (including customer or supplier names, emails, phone numbers, addresses, tax codes, and recorded invoice details) leaves Ludy and is processed and kept by the AI provider you chose (such as Anthropic or OpenAI) under that provider\'s own terms and privacy policy. Connect only an AI app you would share that same information with.',
        },
        {
          kind: 'table',
          caption: 'MCP scopes and data access',
          head: ['Scope', 'Data accessible', 'Never returned'],
          rows: [
            [
              'ludy.read (default, read-only)',
              'Organization identity; customers and suppliers (name, email, phone, address, tax code); recorded sales and purchase invoices; financial overview, cash forecast, open receivables and payables, month-end checklist counts, and cross-app signals; Inbox threads, CRM deals, quotes, sales orders, and bookings; Social posts and channels; non-confidential eSign envelopes; published company-wide meeting minutes (company connections only).',
              'Salaries and payroll; separately stored bank account records; member-private notes and note body text; meeting audio, video, and transcripts; attendees-only meetings; confidential eSign envelopes (such as HR contracts); passwords, signing tokens, and credentials.',
            ],
            [
              'ludy.social.draft, ludy.engage.write, ludy.ads.draft, ludy.notes.draft_write (optional write scopes)',
              'Offered only to an owner or admin connecting for the company, unticked by default, and ticked individually on the consent page. Allows creating AI-marked drafts or proposals (Social posts, ad campaigns, marketing report notes) and, with ludy.engage.write, applying routine Inbox and CRM updates immediately (assigning or resolving threads, internal notes, moving deals, saving draft quotes) marked as AI-authored in Ludy; sending messages or spending money always waits for human approval.',
              'Never posts accounting ledger entries, never approves or sends money, never publishes posts or sends customer messages on its own, and never bypasses human approval in Ludy.',
            ],
            [
              'ludy.member.read (optional member-bound read scope)',
              'Offered only on a member-bound connection when ticked by that member; reads that member\'s own tasks, own published meeting minutes, and own live note metadata (titles and tags only).',
              'Note body text, attachments, unreviewed AI draft notes, other members\' private records, salaries, and separately stored bank account records.',
            ],
          ],
        },
        {
          kind: 'list',
          items: [
            'Immediate revocation: you can disconnect any connected AI app at any time in Ludy under Settings, "Connected AI apps". Access stops immediately on the very next request. Access also stops immediately if your role is downgraded, you are removed from the organization, the organization is paused, or the AI stop switch is turned on.',
            'Daily row limits and expiry: each connection is capped at 2,000 rows per day by default (MCP_GRANT_DAILY_ROWS) until midnight UTC, and an OAuth grant expires after at most 89 days (a fallback pairing code token expires after 30 days).',
            'Audit logging: every grant approval and every MCP tool call is recorded in the organization\'s immutable audit log with the app name, tool name, and outcome.',
          ],
        },
      ],
    },
    {
      id: 'website-analytics',
      title: 'Website traffic analytics (Google Analytics 4)',
      blocks: [
        {
          kind: 'p',
          text: 'The public Ludy marketing website (ludy.vn and ludy.so) may enable Google Analytics 4 (GA4) to measure aggregated traffic and content performance. This runs only on the public marketing site, is not part of the browser extension, and never reads your books or workspace data on Ludy Cloud.',
        },
        {
          kind: 'list',
          items: [
            'Basic metrics: pageviews, referring websites (referrer), browser or device type, and coarse geographic region processed by Google Analytics 4.',
            'Disabled by default on self-hosted installs: self-hosted Ludy deployments (docker compose up) leave GA4 off by default and load no analytics script unless an administrator explicitly configures NEXT_PUBLIC_GA_MEASUREMENT_ID.',
            'How to opt out: you can block or disable Google Analytics at any time using your browser privacy settings, a tracker-blocking extension, or Google\'s official Google Analytics opt-out browser add-on.',
          ],
        },
      ],
    },
    {
      id: 'changes',
      title: 'Changes to this policy',
      blocks: [
        {
          kind: 'p',
          text: 'This policy is being reviewed and may be updated. When the extension changes its browser permissions or the kind of data it handles, this page is updated at the same time, and the version and date at the top change with it.',
        },
      ],
    },
  ],
  contact: { emailLead: 'To ask for deletion or export of your data, or with a question about personal data, email' },
};
