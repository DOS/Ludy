<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Meetings: a follow-up email of the minutes to the people who were at the meeting (design note)

Epic [#932](https://github.com/DOS/Ludy/issues/932). Status: **proposal for the Meetings PO and the owner; docs only, no code.** Written on the Meetings PO's order of 2026-12-23, after the owner said that other AI notetakers read the guests' email addresses and send the summary themselves, and that Ludy should do the same ("B. Nhé").

**Read this first.** A follow-up email after a meeting is already built (L3, [#2590](https://github.com/DOS/Ludy/issues/2590), section "Follow-up email" of [meetings.md](meetings.md)). What is missing is smaller than the request sounds: the invite's addresses are not stored, there is no external-domain flag, the mail does not leave from the org's own domain, and "a person approves" is the recorder's click, not the approval queue. One of these, the approval queue, goes against two accepted ADRs and is the owner's decision (section 3). Everything else is a slice.

## Fit and OPC/SME gate (docs/product/scope.md)

- **Fit:** a one-person company or a small team has a meeting with a client at least monthly and sends the client a thank-you with what was decided and who does what. Today the recorder retypes it.
- **Smallest slice:** the recorder opens the meeting, clicks "Soạn thư cảm ơn", sees the attendees filled in, reads the mail and sends it. No setup beyond the mail sender every org already has.
- **AI part named:** the mail has two styles and both are built. In the structured style the facts (published summary, decisions, action items with owner and date) are built in code from the published minutes, never written by a model, and the recorder's own member Vy words the lead-in and the closing only, told none of the meeting's content (`meetings.followup_words`). In the personal-note style (#4292, `meetings.followup_note`, `meetings.followup.note_start`) the recorder's own Vy writes the body from the published summary, decisions and action items; code checks every figure, date, name, link and contact against the source and refuses the whole draft if one fails. Both go through the AI budget meter and the kill switches, and the recorder ticks "Tôi đã đọc" for what Vy wrote. With AI off the structured style with the fixed words is the draft and no model is called. A person sends every mail.

## 1. What exists today (read for this note)

| Piece | Where | State |
| --- | --- | --- |
| Draft and send: `meetings.followup.draft` (a query), `meetings.followup.send` (R2, `sideEffect: 'external'`, recorder only) | `modules/meetings/src/followup.ts` | built; facts rebuilt from the PUBLISHED result at the send, `STALE_FOLLOWUP` when it changed |
| Mail template and queueing, source `meetings.followup` | `apps/kernel/src/followup-mail.ts`, `packages/kernel/src/mail.ts` (`createMailMessage`), worker `apps/kernel/src/mail-queue.ts` | built; suppression is checked when queued and again at the send |
| Limits | `packages/kernel-contract/src/meeting-followup.ts` | built: 20 recipients per send, 3 sends per meeting per day, 50 distinct addresses per member per day (`RATE_LIMITED`) |
| Recipients | `followup.ts` `candidates()`: the meeting's readers that are members, the contacts linked to the meeting (`meeting_link.party_id`) | built; the recorder edits the list |
| Outsiders | an address that is neither a reader nor a linked contact is flagged and sent only when the recorder ticks it, one by one (`confirmedOutsiders`, `RECIPIENT_NOT_CONFIRMED`); a repeat to the same address needs `confirmRepeat` | built |
| AI words | `meetings.followup_words` (lead-in and closing only), `apps/kernel/src/followup-ai.ts`; the personal-note style: `meetings.followup.note_start` (`modules/meetings/src/followup.ts`), the feature `meetings.followup_note` (registered in `packages/agent/src/meter.ts`, `member-vy/features.ts`, `member-vy/ports.ts`; `packages/agent/src/member-vy/meeting-followup-note.ts`), and the style choice with the "Tôi đã đọc" tick in `apps/app/src/components/meeting-followup.tsx` | built; every text is checked again by the send (no figure, link or address, not empty, not too long); the recorder ticks "Tôi đã đọc" for Vy's words |
| Dialog and the Quick-Send sheet | `apps/app/src/components/meeting-followup.tsx`, `meeting-quick-share.tsx` (#8747) | built |
| Replies | L38 and L38b: which recipients answered, read per action item | built |
| Erasure | `modules/meetings/src/followup-erase.ts`: the mail payload is dropped on a meeting delete, the text retention purge, a redaction (`droppedQueuedMails`) and a personal erase | built |
| Sender | the org's verified sender domain, SPF, DKIM, DMARC (`modules/email/src/domain.ts` `resolveFrom`) and a bring-your-own provider | built for campaigns, sequences and welcome mail; **the follow-up does not use it** (the template sets no `fromAddress`), so it leaves from the deployment's `SMTP_FROM` |
| Opt-out | one-click unsubscribe and the consent ledger exist for marketing only; the follow-up is transactional, with no unsubscribe link; a hard bounce suppresses the address for the org | partly |

## 2. What the owner asked for, against what exists

| The request | Today | Gap |
| --- | --- | --- |
| Read the guests' email addresses from the invite | Calendar sync reads the invitees (`packages/channel/src/calendar-attendees.ts`, Google and Microsoft; CalDAV does not) but stores only keyed hashes (`ludy_meetings.calendar_agenda.attendee_email_hashes`, migration `20270402160000_...attendee_hashes.sql`: "without storing raw emails"). A hash cannot be mailed. | **Missing.** Needs a decision on keeping the addresses (section 4). |
| Send the summary themselves | The recorder sends with one click; the mail holds the shared summary, decisions and action items. | Built. |
| Flag external domains | Only "not a reader or a linked contact" is flagged, by the server, with no comparison with a domain: a linked contact of any domain is never ticked. | **Missing**, small, but a rule of the send command and not only a label (S3). |
| Come from the company's own address | The follow-up leaves from the deployment sender. | **Missing**, small (the sender code exists). |
| An AI draft of the recap | **Built:** the personal-note style (#4292): the recorder's Vy writes the body from the published summary, decisions and action items, grounding-checked, metered, ticked by the recorder. In the structured style the facts stay code-built. | Built. S7 below is only what is still missing (section 5). |

## 3. The owner's decision: where does "a person approves" live?

The Meetings PO's first sketch was: Vy drafts, a person approves it in the approval queue, then it is sent. The repo already has a person's approval, in another place:

- **Option A, the recorder's own approval (built).** The recorder reads the mail in the meeting screen and clicks send (R2). Nobody else sees the meeting's text. No ADR changes. This is what [meetings.md](meetings.md) row L3 says ("Vy drafts, a person sends (R2). Nothing is sent without a person") and what [#8747](https://github.com/DOS/Ludy/issues/8747) states for every external send. **Recommended.**
- **Option B, the approval queue (`kernel.proposal`).** It would put the mail where an owner or admin approves. Two accepted ADRs forbid exactly that today:
  - [ADR-0047](../adr/0047-meeting-notes-audio-and-transcripts.md): no Vy run writes "a mail or a proposal"; action items are not proposals because "the approval queue is read by approvers who may not be readers of the meeting" (an attendees-only meeting); and Vy's draft reaches an org-visible sink only through the recorder's click.
  - [ADR-0049](../adr/0049-member-scoped-vy.md): Vy in member mode cannot write `proposal`, and its "Not changed, and if it must change it goes back to the owner" list holds "no R2 or R3 and no approval by Vy in member mode".
  - [crove-os-kernel.md](crove-os-kernel.md) item 19 (owner decision 2026-10-21) says "every follow-up mail is a proposal a human approves". The later ADRs and the built L3 chose the recorder's click, so the plan sentence and the ADRs disagree. This note flags it for the owner to settle; it does not decide it.
  - Cost of B: an owner decision, a new ADR, a proposal kind visible only to the meeting's readers, an approver rule such as "the recorder or a reader" instead of owner or admin, the `ENGAGE_PROPOSALS` list and its database policy function kept equal, a step-up and four-eyes review. Size L, Platform.

Per AGENTS.md, going against an accepted ADR is a stop case for the owner, not for a worker. **Question for the owner: is the recorder's click (A) enough, or does the owner want the approval queue (B)?** Everything below assumes A and says where B would change it.

## 4. Recipients: the people on the invite

Three ways to get the addresses, from the smallest:

1. **The recorder confirms a list.** The dialog offers the meeting's readers and linked contacts (today) and a box to paste the invite's addresses. Nothing new is stored. Smallest, but it is the retyping the owner wants gone.
2. **Keep the raw invite addresses per meeting.** Calendar sync already reads them and drops them. A new table with ONE ROW PER (meeting, address), a proposal and nothing of it exists yet: `org_id`, a surrogate `id` (`PRIMARY KEY (org_id, id)`, as every tenant table has), `meeting_id`, the address, `UNIQUE (org_id, meeting_id, address)`, RLS through `is_meeting_reader`. It is filled for a meeting the recorder links to the calendar event, and its erase hooks go where the follow-up payload's already are (`modules/meetings/src/followup-erase.ts`, the meeting delete and the text retention purge, a redaction, a personal erase), and it is listed in the personal-data registry. **Recommended**, in two steps (the data, then the dialog). It stores third parties' addresses: the owner (and a lawyer, like #5916 for the HR copy) should decide the retention before it is built, and the calendar scope must be re-checked (the Google scope for reading events is already in the plan, #3171, paused until the DOS ID broker exists; the Microsoft one is #3172).
3. **Use the hashes.** Cannot work: a hash is not an address.

**External domains.** Flag an address whose domain is not one of the org's own: the domains of its members' addresses and its verified sender domains; free mail domains (gmail.com and the like) count as external. The flag has to be a rule of the send command, not only a label: `meetings.followup.send` today puts every address of `candidates()` (readers and linked contacts) outside the "outsider" group, whatever its domain, so a label in the dialog alone would still let the server accept an external address with no tick. S3 therefore computes the org's domains on the server and refuses the send (`RECIPIENT_NOT_CONFIRMED`) for an address of another domain that is not a contact the recorder linked to the meeting, until the recorder ticks it. Linked contacts keep today's behavior on purpose (the recorder linked them, they are the point of the mail); the invite's attendees (S5) are candidates of their own kind, so the rule applies to them. **Decided by the Meetings PO (2026-12-23):** linked external contacts keep NO tick, since linking a contact to the meeting is already a deliberate choice by a person; they do get the "external" label in the dialog, so the recorder sees it.

**Who is on the list.** The invite's attendees only, never a domain or a distribution list typed by the model; at most the existing 20 per send; the recorder removes anyone before the send; a suppressed address is shown as suppressed and never sent (built).

## 5. The flow (option A)

1. The recorder publishes the minutes (redaction and the pre-share check, L50, happen before this; a line with a contact is never given to the model).
2. The recorder clicks "Soạn thư cảm ơn". The dialog fills the attendees from the invite (section 4), flags the external ones, and shows the mail: lead-in, the published summary, decisions, action items with owner and date, closing. The facts are code-built. Vy words only the lead-in and closing, if AI is on and the budget allows (`meetings.followup_words`).
3. The recorder edits, ticks "Tôi đã đọc" for Vy's words, ticks each external address, and clicks send. The server rebuilds the facts, runs the guards again, checks the limits and the suppression list, and queues the mail (`meetings.followup`).
4. Replies come back to Hộp thư when the deployment receives mail (Reply-To), and L38 shows who answered.

**Why the structured style keeps the facts code-built, and what the AI-written style already is.** A model that writes the facts can carry a transcript's injected line into a mail that leaves the company, so in the structured style the facts are a list built from published, redacted rows, which is what makes the mail safe to send to a guest. The AI-written recap the owner may have in mind already exists as the personal-note style: the recorder's Vy writes the body, the guards of `meeting-followup-note.ts` refuse the whole draft on a figure, date, name, link or contact that is not in the source (and, since #12183, on a decision or action item it leaves out or puts under another owner or day), and the recorder reads and ticks it. Nothing new is needed for "an AI draft of the recap"; S7 is limited to what is still missing.

## 6. AI off, fail closed, PII, opt-out

- **AI off:** the fixed Vietnamese or English words are the draft; no model is called (built).
- **Fail closed:** a stopped, spent, failed or refused model call leaves the fixed words; a text that fails a check is refused by the send, never repaired; unknown mail outcomes are `ambiguous`, never retried blindly (built).
- **PII and redaction:** the mail holds only published, redacted rows; the redaction (recorder-confirmed) happens before the publish; a redaction after a queued send stops the unsent mail; a meeting past its text retention date cannot be sent; the payload is dropped on every erase path (built). New: a meeting whose consent policy does not allow sharing outside the org must refuse the send (to be checked against `meetings.consent_policy`, slice S5).
- **Opt-out:** today a hard bounce and a hand-added suppression stop mail to an address. New (slice S6): one line in the footer ("Trả lời thư này để dừng nhận thư theo dõi") and a reply that says stop adds the address to the org's suppression list when the deployment receives mail; without inbound mail the recorder adds it by hand. No unsubscribe link or token is added (the mail carries none, by design).

## Slices (code PRs after the owner answers section 3)

| Slice | What | Size | Needs |
| --- | --- | --- | --- |
| S1 | The owner's answer to section 3 (A or B) and to the retention of invite addresses | decision | owner |
| S2 | Send the follow-up from the org's verified sender domain when it has one (`resolveFrom`), else the deployment sender | S, one PR (`followup-mail.ts`, a test) | none for code; the org's domain DNS is the org's own step |
| S3 | External-domain rule: the server computes the org's own domains (its members' addresses and its verified sender domains) and refuses the send with `RECIPIENT_NOT_CONFIRMED` for an address of another domain that is not a linked contact, until the recorder ticks it (free mail domains count as external); the dialog shows the "external" label for every external address, linked contacts included | S, one PR (`followup.ts`, kernel-contract, UI, tests incl. a linked contact and an invite address of another domain) | none (decided by the Meetings PO: linked external contacts keep no tick and get the "external" label) |
| S4 | Keep the raw invite addresses per meeting: migration, RLS, erase and retention hooks, personal-data registry, the sync call | M to L, protected path (migrations) | owner (retention), a lawyer's answer on third-party addresses, calendar scope (#3171, #3172) |
| S5 | The dialog fills the attendees from S4 as candidates of their own kind, so the S3 rule applies to them; the send refuses a meeting whose consent policy forbids sharing outside the org | S to M | S4 |
| S6 | Opt-out line in the footer and the reply "stop" to suppression | S to M | inbound mail on the deployment for the reply path |
| S7 | Offer the existing personal-note draft first when AI is on and the budget allows (a default in the dialog and in the Quick-Send sheet), and measure its honest loss: how often its grounding checks refuse the draft of a gold meeting's published minutes | S (a UI default and a measurement on the gold minutes; no new feature key). One guard was added after the measurement (#12183, the PO's decision of 2026-12-23): the draft is refused whole when the note leaves out a decision or an action item, or puts an owner or a day under another item; the send is not guarded, because the recorder may trim their own note after ticking "Tôi đã đọc" | none: the style, its guards and its metering exist |
| S8 | Only if the owner picks B: the approval queue variant (ADR, proposal kind, approver rule, `ENGAGE_PROPOSALS` and the policy function, step-up) | L, Platform, protected paths | owner decision, a new ADR |

S2, S3 and S6 are independent and need nothing from the owner; S4 and S5 are the part the owner asked for and wait on S1; S7 is a small default and a measurement (the AI draft already exists); S8 exists only under B.

## What needs a person (does not block S2 and S3)

- **The sending address and provider** (`SMTP_FROM`, `MAIL_PROVIDER` and its key, DNS for SPF, DKIM, DMARC and the bounce domain) is the deployment's and each org's own setup; the pilot step is the runbook [email-ses-pilot-cutover.md](../runbooks/email-ses-pilot-cutover.md), a production and secret step that only the owner approves in the coordinator's chat. No secret belongs in the repo.
- **Inbound mail** (`INBOUND_DOMAIN`, `INBOUND_SECRET`, the mail worker) for Reply-To, L38 and the "stop" reply.
- **The lawyer's answer** on keeping third parties' addresses and on a guest receiving a meeting's minutes (the notice and consent kit A1 and A2 already tell guests the meeting is recorded).
- **The owner's decisions:** A or B (section 3), the retention of invite addresses (section 4).
