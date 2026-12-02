# 0063. An HR copy of published meeting minutes: attach an interview or a 1:1 to a candidate or employee record, with its own consent, off until the lawyer's PDPL review

- Status: **Proposed** (design only, step 1 of [#5914](https://github.com/DOS/Ludy/issues/5914); no code, no migration). The feature itself is an owner decision of 2026-12-02 ("Làm, kèm đồng ý riêng": build it, with its own consent), taken knowing that a lawyer must review it before it is switched on. The engineering choices below are the Meetings worker's, for the Meetings PO, the HR line and the Platform PO; the points that are not settled are in "Open questions" and each names who answers it. The Meetings PO's answers M1 to M6 on [#5915](https://github.com/DOS/Ludy/pull/5915) (2026-12-02) are folded in (M3 and M6 are narrower than the first draft); it is merged as a design record only after the HR line has answered H1 to H5, and there is no code before that.
- Date: 2026-12-02
- Deciders: owner (JOY) for the feature and for "off until legal review"; everything else here is a recommendation until the Meetings PO and the HR line agree it.
- Builds on: [ADR-0047](0047-meeting-notes-audio-and-transcripts.md) (who reads a meeting, consent, retention), [ADR-0053](0053-per-org-app-enablement.md) (an app switched off keeps its keeping duties), [ADR-0017](0017-crypto-shredding.md) (subject keys), [ADR-0055](0055-three-capture-paths-one-meeting.md) (the consent record: who, when, method, notice version), [ADR-0046](0046-payroll-for-small-teams.md) (employee data, ten years of retention), [ADR-0054](0054-rebrand-internal-crove-identifiers-to-ludy.md) (the `ludy_` names used here).
- Amends: [ADR-0047](0047-meeting-notes-audio-and-transcripts.md) driver "Erasure must reach every copy the org controls, or the docs must name the copy that stays and for how long": this ADR names one copy that stays, the HR copy, and for how long (decision 5). The reader rule of ADR-0047 section 2 is not changed.
- Issue: [#5914](https://github.com/DOS/Ludy/issues/5914); origin: the research round on [#932](https://github.com/DOS/Ludy/issues/932#issuecomment-7338872541) ("the recording notice covers recording, not an HR file; HR readers differ from meeting readers; it needs the lawyer's view on PDPL").

## Context and problem statement

An owner who interviews a candidate, or holds a 1:1 with an employee, ends up with minutes in Meetings and a person's file in HR, and today the two do not meet. The owner decided that the **published minutes** of such a meeting may be attached to one HR record, with a consent of its own, and that the feature ships switched off until a lawyer has reviewed the consent text and the retention.

Why this needs a design before code: the minutes of a meeting are read under ADR-0047's reader rule (the recorder, the `meeting_reader` rows, the whole org for an org-visible meeting), an HR file is read under HR's rules (owner and admin; for a 1:1 also the employee's manager and the employee), and the two sets of readers differ. The recording notice (A1) covers a recording, not an HR file. The data subject (the candidate or the employee) may not be a member of the meeting at all. And the owner's rule for erasure is the opposite of every other copy of minutes: erasing the meeting does not erase the HR copy, and erasing the HR record removes the copy.

The scope gate ([scope.md](../product/scope.md)) applies:
- **Fit:** a small company interviews and holds 1:1s at least monthly, and keeps notes about them somewhere. One person (the owner) is both the recorder and the HR reader. Nothing here needs several entities, SSO or an agency console.
- **Smallest slice:** one switch, off by default; with it on, one button on a meeting and one list on a record. No setup beyond the switch.
- **AI part named:** none added. The minutes may have been written by Vy, in which case the copy says so (decision 8); the core works with AI off; no model call is made by an attach; a person clicks, and the copy never feeds an HR decision on its own.

## Decision drivers

- A copy of personal data in an HR file is a new purpose of processing. It needs its own notice, its own consent record, its own readers and its own clock, and the org must be able to turn it off.
- Modules name no other module's schema. The Meetings side must not read an HR table, and the HR side must not read a Meetings table.
- A Meetings definer returns no text (the invariant `meetings-readers`). The text path to HR goes through a command, not a definer.
- Erasure must be written down on both sides and tested on both sides.
- The open-source core runs with `docker compose up`. Nothing here may need a DOS service.
- Reuse before building: the recorder's click with a re-read of the published rows and a digest key (follow-up mail, chat post, deal update), the owner-switch guard trigger (the minutes link), the consent record fields (ADR-0055), the personal-data registry and the purge and export coverage tests.

## Decisions (recommendations, for agreement)

### 1. What is copied: a frozen snapshot of the published summary, decisions and action items

- The copy holds exactly what the recorder published and no more: the published summary text, the decisions, and the published action items (title, who, when). It is taken from the **published** rows (`meeting_result` with stage `published`, published `action_item`s), so nothing a person has not reviewed can be copied: a draft or a row still marked as the model's text (`tainted`) is never published, so it is never attached.
- It never holds the transcript lines, the chapters, the highlights, the audio or the video. This matters because the same publish click also publishes transcript lines and chapters (#4899): "published" is not the same as "minutes", so the attach command names the three parts it takes and no others.
- The language is the original language of the minutes. A second-language version (`minutes_version`) is not copied in the first version of the feature.
- It is a **snapshot**, not a live link: it freezes at the moment of the attach, with the digest key (`minutesKey`) of the published rows it was taken from. If the recorder republishes later, the copy does not change; the HR reader sees "the meeting was published again after this copy" and the recorder may attach again (a new copy, with the confirmation that a repeat asks for, as `CHAT_ALREADY_POSTED` does). A live link would put a later edit, a redaction or an erasure of the meeting into an HR file without a new consent, which is the opposite of what the owner chose.
- **The copy says when its meeting moved on** (Meetings PO, M2). The screen of the copy shows a note when the source meeting was published again, redacted or erased ("biên bản đã được công bố lại" or "đã xoá ở Cuộc họp"). The note comes from a status code only (`current`, `republished`, `redacted`, `erased`) answered by a metadata-only Meetings definer for the copy's meeting id and digest key; it returns no text (the invariant `meetings-readers` names its metadata-only definers one by one, so this is a named addition, like `meeting_owner_list`). Redaction and erasure of the meeting **never reach the copy** (decision 5). Whether that is lawful is lawyer question L3, and it must be confirmed before the switch can be turned on.
- One copy belongs to one meeting and one HR record. A meeting may be attached to more than one record only by separate, separately consented attaches.

### 2. Where it lives, and how the click reaches it

- **HR side:** a new child table of the HR module, `ludy_hr.record_minutes` (name open), `PRIMARY KEY (org_id, id)`, tenant RLS by `crove_kernel.apply_tenant_rls`, with `candidate_id` XOR `employee_id` (a check), the legal-entity scope filled from the HR record (`legal_entity_fill`, as the other HR children), and the columns of decision 3 for the consent. It carries the minutes text (summary, decisions, items as JSON), the source meeting id **without a foreign key** (modules name no other module's schema; the copy must outlive the meeting), the kind (`interview` or `one_on_one`), the language, the digest key, who attached and when, the Vy marker of decision 8, and its own retention date (decision 5). HR child tables are bespoke today (there is no generic "file or note on an HR record" link table), so this follows `one_on_one_note` and `interview_scorecard`; it does not use `ludy_kernel.file`.
- **Meetings side:** a small marker table, `ludy_meetings.minutes_hr_link` (name open): `meeting_id`, the attach time, an opaque copy id. It holds **no HR identifier** (no record id, no name, no kind of record), has no foreign key to HR, and goes with the meeting (`ON DELETE CASCADE`), while the copy stays. The marker is shown **only to the recorder of the meeting and to the org's owner and admins** (its RLS names them), never to any other reader of the meeting (Meetings PO, M6): "this meeting is in someone's HR file" is itself sensitive. It is narrower than the scope text of #5914, which let a meeting reader see that minutes are attached; the PO decided the stricter rule and briefs the owner.
- **The click:** `meetings.minutes.attach_hr` is a Meetings command (recorder only, `confirmed: true`, risk R2). In one transaction it locks the meeting row, re-reads the published rows, checks the switch and the consent, refuses a meeting whose visibility is not `attendees` (`HR_MINUTES_MEETING_VISIBILITY`, 422: an interview or a 1:1 is an attendees-only meeting, and an org-visible meeting is refused in the first version, Meetings PO, M3), refuses a second copy of the same meeting for the same record unless `confirmRepeat` is sent (one live copy per meeting and record, `HR_MINUTES_ALREADY_ATTACHED`, 409; a confirmed repeat replaces the earlier copy in the same transaction and carries a new consent record, Meetings PO, M4), builds the payload and calls the HR command `hr.minutes_copy.create` through `ctx.run`, the way the deal update reaches CRM. The HR command makes the HR-side checks (decision 4). Detach is the same in reverse (decision 5).

### 3. The consent: its own notice, stored with the copy so it outlives the meeting

- **A notice version of its own**, kept in the meeting-recorder notice kit beside the A1 and import notices, with the same discipline: vi and en text, a version string of at most 20 characters (proposed `2026-12-hrm-v1`), added to the contract's list of known versions, a test that ties the string to the text, and `reviewed: false` with a review issue until the lawyer has read it. The text says, in plain words and before anything is attached:
  1. what is attached: the summary, the decisions and the action items of this meeting, written by the people in it and (when it is so) by Vy, and **not** the recording and not the transcript;
  2. where it goes: the HR file of this named person, as an interview or a 1:1;
  3. who will read it: the owner and the admins of the company (and, if the HR line decides so, the person's manager and the person themself), and **not** the other people who can read the meeting;
  4. for how long: for as long as that HR record is kept (decision 5), and that deleting the meeting does not delete it;
  5. that the person can ask to see it and, where the law allows, to have it erased, and how.
- **The record** holds who confirmed, when, the method (told at the start, in writing, in the invitation; the same list as ADR-0055) and the notice version, plus **who the notice was given to** (the candidate or the employee), because the data subject, not only the participants of the meeting, is the one who must be told. It is stored **on the copy, on the HR side**, and not on the meeting row: the meeting's own consent record is "kept as long as the meeting's text and deleted with it" (ADR-0047 section 6), so a consent kept on the meeting would die while the copy survives. Without a consent record for this attach the command is refused (`HR_MINUTES_CONSENT_REQUIRED`).
- **Whose act is the consent?** The recorder's statement that the person was told and agreed is the evidence this design records, as A1 does for a recording. Whether that is enough for PDPL, or the data subject must give it themself (a link, a signature), is a **lawyer** question (open question L1); the design leaves room for either: the consent record carries a method, so a later method ("the person confirmed by link") is a new value, not a new table.
- There is no per-meeting standing consent: each attach carries its own, and a repeat attach asks again.

### 4. Who can attach and who can read

- **Attach:** the meeting's recorder, and the recorder must also be allowed to write that HR record. The candidate side is strictly owner and admin (restrictive policies `owner_admin` and `le_scope`; there is no `hr` role, the org roles are `owner`, `admin`, `member`, `viewer`). So in the first version an attach is possible when the recorder is the owner or an admin, which is the case of the small company this is for. For a 1:1 the employee side is wider (the active department manager of the employee, the employee themself, `can_access_one_on_one_note`); whether a manager who is the recorder may attach a 1:1 to the employee's record is open question H1.
- **Read (recommended first version):** the **owner and the admins** of the org, with the legal-entity scope of the record, through a sensitive query (an audit row is written before the read, as for the other HR personal data). This is the candidate rule, it is HR's whole pilot rule today (HR is on for owner and admin only), and it is the strictest of the options. The alternative, "1:1-style" (add the employee's active department manager and the employee themself for an employee record), is open question H1; it can be added later without a migration of the data, by widening a policy and the notice text and bumping the notice version.
- **A meeting reader who is not an HR reader sees nothing of it**, not even the marker: the marker is shown only to the recorder and to owner and admin (decision 2, M6). Only `attendees` meetings can be attached in the first version (M3), so the case of an org-visible meeting never arises; if a meeting's visibility changes after the attach, the copy is not touched, because it is not a meeting row. The HR copy is not a meeting row: ADR-0047's reader rule does not reach it, and no meeting policy mentions it.
- **No policy reads the other side.** The Meetings definers keep returning no text. The text lives in the HR table, written by the HR command, read by HR queries, under HR's RLS.

### 5. Retention and erasure, on both sides

**Meeting side (what does not happen):**
- Deleting the meeting (`meetings.meeting.delete`), the owner's compliance delete (`meetings.meeting.owner_delete`), the text retention purge, the shred replay, a redaction of the published minutes and a personal erase of a name **do not touch the HR copy**. The marker goes with the meeting. This is the owner's rule, and it is the one place the HR copy differs from every Meetings-side copy (the minutes link holds no text; the follow-up mail, chat and webhook payloads are dropped with the meeting; only the Notes copy outlives it today, by accident of design, and is reached only by value).
- This ADR names the copy that stays, as ADR-0047's driver requires: **the HR copy stays for the HR record's own retention.** The meeting's text retention date does not apply to it.

**HR side (what does happen):**
- **Erasing the HR record removes the copy.** Erasing a candidate (`hr.recruiting.candidate.erase`, owner, allowed only when the candidate is hired or rejected) and erasing an employee (`hr.payroll.employee.erase`, owner, allowed only after the HR retention of ten years from the end of employment, `HR_RETENTION_YEARS`) blank the copy's text to the erased shape (`'[erased]'`, as `one_on_one_note` does) and set its `erased_at`. Both commands add the new table to their declared writes.
- **The copy's own clock** is the record's clock: it has no clock of its own beyond the record's. Today the candidate record has no automatic timer (only the manual erase after hired or rejected) and the employee record has ten years; whether the copy needs a shorter clock, and whether a sweep is added at all, is open question H3 and lawyer question L2. The notice (decision 3, point 4) must state the clock in force at the time of the attach.
- **Detach:** the attaching recorder and the HR owner or admin can remove a copy at any time (`meetings.minutes.detach_hr` from the meeting, `hr.minutes_copy.delete` from the record); the text is deleted, an audit row keeps the ids. When the attaching recorder has left the org, the HR owner or admin detaches or erases the copy (Meetings PO, M5). Whether a copy on an employee record may be deleted inside the ten-year retention is open question L3.
- **Personal erase by value** (`kernel.personal_data.erase`): a person who asks for erasure and is named in the copy is reached by the registry. The new text columns are classified in the HR manifest, registered in the personal-data registry with the handling `erase`, given a finder and a redaction step, as the invariant `personal-data` requires. Whether this erasure may override the ten-year HR retention is a lawyer question (L3).
- **Subject key (ADR-0017):** the copy's text may be sealed under the HR record's subject key where one exists (the employee), so that the employee's erasure is a key shred and not only a blanking. This is optional for the first version (open question H4).
- **Org purge and export:** a forward migration restates `ludy_kernel.org_purge` with the table child before parent (every restatement lists the HR tables); the table is an owner-run export row (`OWNER_RUN_EXPORT_TABLES`) or is named in `NOT_EXPORTED` with a reason. The coverage tests fail otherwise.
- **Backups** stay "the last copy", as ADR-0047 says for every personal column.

### 6. Off until the lawyer's review, in two keys

1. **A code constant, empty at first.** `HR_MINUTES_APPROVED_NOTICE_VERSIONS` (in the contract package, frozen, **empty**), the way `MISA_GATES_DONE` holds the gates that are done: a version is added only by a reviewed pull request that links the recorded lawyer sign-off (a document under `docs/legal/` and the issue comment). The attach command refuses a notice version that is not on the list (`HR_MINUTES_LEGAL_SIGNOFF_MISSING`), and so does the switch command below. While the list is empty nothing can be switched on, whatever an org's owner does. A lawyer's approval of one version does not bind a later one: a new text is a new version and a new reviewed pull request.
2. **An org switch, off by default.** `ludy_kernel.tenant.hr_minutes_attach boolean NOT NULL DEFAULT false`, with a guard trigger (owner or admin in the org's own context, or staff; the pattern of `meeting_minutes_link`), written only by a command (`kernel.org.set_hr_minutes_attach`, owner and admin, risk R2, an audit row with the previous and the new value) that refuses `true` while key 1 is closed. The first migration of the feature is a protected path: it needs `-- migration-lint: cross-module` lines for the tenant table and the PO's independent security review.
- The switch gates **writing**: attach and detach are refused with the switch off (`HR_MINUTES_OFF`, 409). **Reading and erasing what is already attached** are not gated by it: the owner who switches it off, or the legal state that changes, must still be able to read, detach and erase. An invariant test pins that the keeping commands run with the switch off.
- The org switch is the org's own choice and key 1 is the product's: a self-hosted org carries its own legal responsibility for the processing, so the constant can be changed in a fork; the AGPL core does not hide that, it only makes the default safe.

### 7. The two apps: attach needs both, keeping needs neither

- Meetings belongs to the `teamwork` app and HR to the `hr` app, so an attach is cross-app: it needs **both on and entitled** (ADR-0053), the switch of decision 6, and an HR record the caller may write. Either app off answers `MODULE_OFF`.
- Erasing, detaching and the nightly keeping jobs declare `runsWhenOff` (the exact list is in `app-gate-keeping.test.ts`, a protected file, so each new keeping command is a two-step change). With Meetings off the HR copy stays and stays readable under HR's rules; with HR off the marker stays on the meeting and the copy stays in the database, unread, until HR is switched on again or the record is erased.

### 8. AI

- The attach is not a model call and calls no model. The core works with AI off.
- The copy keeps the **source of the text** (`manual`, or the Vy feature that wrote the minutes) and the screen shows "written with Vy" to the HR reader, as the Vy badge does in Meetings. Taint is not copied (a tainted row cannot be published), but the marker keeps an HR reader from taking a model's sentence for a person's.
- **No automatic reading by AI:** no HR AI feature (the 1:1 assistant, the scorecard summary, the careers AI) reads the copy in the first version, and none may decide on it. The AI rule of HR stays: a person decides (134/2025/QH15, see #5383).
- The command reads only published rows, so it is not a sink of `MEMBER_VY_SINKS` (that list is for commands that read a member's private Vy result). If the review disagrees, the sink invariant says so and the command moves to the consumer file.

### 9. The commands, the audit and the tests to come

**Commands** (each with `access`, a risk class, a `target`, vi and en text, and a row in the command list tests):
- `meetings.minutes.attach_hr` (Meetings, recorder, R2, `confirmed`), `meetings.minutes.detach_hr` (Meetings, recorder, R2);
- `hr.minutes_copy.create` (HR, called through `ctx.run` by the attach, never from the browser), `hr.minutes_copy.list` and `hr.minutes_copy.get` (HR queries, owner and admin, `sensitive: true`), `hr.minutes_copy.delete` (HR, owner and admin, R2, `runsWhenOff`);
- `kernel.org.set_hr_minutes_attach` (owner and admin, R2);
- the erase hooks in `hr.recruiting.candidate.erase` and `hr.payroll.employee.erase` (their declared writes and bodies change).

**Audit:** ids, counts, the notice version, the kind and the language; **never the text, and never a classified column by name** (the audit-facts scan refuses it).

**Tests, in the order a reviewer needs them** (the invariant ones are protected files):
1. Read access, by db tests: an HR reader (owner, admin) reads the copy; a meeting reader who is not in HR sees the marker and no content; a member and a viewer see nothing; another org sees nothing; an entity-limited admin does not read a record outside their scope; the marker is shown to the recorder and to owner and admin and to no other meeting reader.
2. Attach rules: refused from an org-visible meeting, refused for anyone but the recorder, refused a second time for the same meeting and record without `confirmRepeat` (and a confirmed repeat replaces the copy and records a new consent), and the status note answers `republished`, `redacted` and `erased` without returning text. Consent: refused without it, refused with an unknown or unapproved notice version, refused when the subject is not named; the consent record outlives the meeting.
3. Switch: off by default; cannot be set while `HR_MINUTES_APPROVED_NOTICE_VERSIONS` is empty; guard trigger refuses a member and a direct update; with it off, attach is refused and read, detach and erase still run.
4. Retention and erasure, both sides: delete the meeting, owner delete, text purge and shred replay leave the copy; the marker goes; erasing the candidate or the employee blanks the copy; detach removes it; personal erase by value reaches it; org purge and org export cover the table.
5. Invariants: `rls-matrix` (the table is registered first in `PENDING_TABLES`, in an invariant-only pull request, as #5425 and #5383 did), `personal-data` (every column classified), `org-purge` and the export coverage, `app-gate-keeping` (the new `runsWhenOff` commands), `meetings-readers` (no Meetings definer returns the text), `audit-facts`, `org-app-gate` (`MODULE_OFF` for either app).
6. The notice: a test ties the contract string to the vi and en text; a test that a notice with `reviewed: false` is not in the approved list.

**Slices (each one issue, one pull request, in this order):** (A) invariant-only: register the table in `PENDING_TABLES`; (B) the migration (the HR table, the marker, the tenant column and its guard), the manifest and registry entries, the empty approved list; (C) the commands and their tests; (D) the screens (the button on a meeting, the list on a record, the switch in Settings), vi and en; (E) erase, purge and export wiring if not already in B. The legal review (#2585 and a new HR issue) runs in parallel and is the only thing that opens key 1.

## Considered alternatives

- **A live link instead of a snapshot.** Rejected: an edit, a redaction or an erasure of the meeting would reach an HR file without a new consent, and the owner's rule (erasing the meeting does not erase the HR copy) would need a hidden second copy anyway.
- **The consent on the meeting row** (a new column beside `consent_notice_version`). Rejected: it dies with the meeting while the copy survives, and it records the wrong thing (the meeting's recording, not the HR purpose).
- **Give every reader of the meeting read access to the HR copy.** Rejected: the readers of a meeting are not HR's readers, and the owner's decision lists "a meeting reader who is not an HR reader sees only that the minutes are attached" (narrowed further by the Meetings PO, M6: such a reader sees nothing).
- **One generic attachment table for any record of any module.** Rejected for now: HR has no such pattern, the access rules differ per record type, and a generic table would need a policy that knows every module. A bespoke child, as the other HR children are, is smaller and reviewable.
- **A Meetings definer that returns the minutes text to HR.** Rejected: the invariant `meetings-readers` forbids a Meetings definer that returns text, and the locked exceptions are named, owner-decided functions.
- **A staff-only DB column for the legal sign-off.** Possible, but a self-hosted org has no "staff" and the sign-off is about the product's text, not about one org; a reviewed constant (the `MISA_GATES_DONE` pattern) is visible in the code and the history. Open question O1 asks the PO and the owner to confirm the mechanism.

## Consequences

- One new HR table, one small Meetings marker table, one tenant column and one guard, all in protected migrations that need the independent security review; one new notice version and its text; a short list of new commands; and edits to two erase commands, the org purge, the export coverage and the personal-data registry.
- The ADR-0047 reader rule is unchanged and the Meetings definers still return no text; the HR copy is a new place with HR's rules, named here as the copy that stays.
- Nothing ships to a user until the approved list is changed by a reviewed pull request that links the lawyer's sign-off, and then only for an org whose owner switches it on.

## Open questions

Each names who answers it. My recommendation is first; "without an answer" is what the code slices assume.

**For the HR line (`line:hr`)**
- **H1. Who reads.** Owner and admin only (recommended; the candidate rule and HR's pilot rule), or also the employee's active department manager and the employee themself for an employee record (the 1:1 rule, `can_access_one_on_one_note`)? Does an employee read their own file copy? A candidate has no login. Who may attach a 1:1 to an employee record: only owner and admin, or also the manager who recorded it? Without an answer: owner and admin only, for both attach and read.
- **H2. One table or two.** One table with `candidate_id` XOR `employee_id` (recommended), or one per record type? Both need the legal-entity scope; a meeting has none, so it is taken from the HR record.
- **H3. Retention clock.** The candidate record has no automatic timer and the employee record keeps ten years after the end of employment. Does the copy follow those, or does it get a shorter clock of its own, and is an automatic sweep added at all? Without an answer: the copy follows the record, no sweep.
- **H4. A hired candidate.** Do the minutes follow `hired_employee_id` into the employee file (the clock changes from none to ten years) or stay on the candidate record (recommended: stay, and say so in the notice)? Is the copy sealed under the employee's subject key, so that erasure is a key shred (optional in the first version)?
- **H5. AI.** Confirm that no HR AI feature reads the copy (the 1:1 assistant, the scorecard summary, the careers AI) in the first version (recommended).

**Answered by the Meetings PO on [#5915](https://github.com/DOS/Ludy/pull/5915) (2026-12-02)**
- **M1. Content:** agreed (decision 1). Only the published summary, decisions and action items, in the original language; never the second-language version, the transcript, chapters, highlights or the recording. Names in action-item `who` are acceptable because the copy is shown only to HR readers; L4 below still applies.
- **M2. After the attach:** the copy stays frozen and shows a note when the meeting was published again, redacted or erased (decision 1); redaction and erasure of the meeting do not reach the HR copy (decision 5); L3 must confirm that this is lawful before the switch can be turned on.
- **M3. Visibility:** narrower than the first draft. Only `attendees` meetings can be attached, by the recorder only; an org-visible meeting is refused (decision 2).
- **M4. Repeat attach:** agreed. One copy per meeting per record; a repeat needs a confirmation (decision 2).
- **M5. The recorder leaves:** agreed. The HR owner or admin detaches or erases the copy (decision 5).
- **M6. The marker:** narrower than the first draft. An id-only marker (a boolean and a date), shown **only to the recorder and to owner and admin**, never to other readers of the meeting (decision 2).

**For the lawyer and the owner** (L1 to L4 and the consent text are filed as [#5916](https://github.com/DOS/Ludy/issues/5916); #2585 is Meetings and does not cover HR; O1 goes to the owner)
- **L1. Whose consent.** Is the recorder's statement that the person was told and agreed enough, as for a recording, or must the data subject give it themself? Does a candidate's PDPL consent from the careers portal cover an interview's minutes, or is a separate consent needed?
- **L2. Retention.** What retention may the notice promise for an interview of a candidate who is not hired, and for a 1:1 of an employee? Is "as long as the HR record" an acceptable statement?
- **L3. Erasure and withdrawal.** If the person withdraws their consent or asks for erasure after the attach, does that override the ten-year employee retention? May a copy be detached inside it?
- **L4. Sensitive content.** Interviews and 1:1s may carry health, family or union facts. Does the notice need an extra warning, or a rule that such content is not attached?
- **O1. The mechanism of the sign-off.** A reviewed code constant (recommended, decision 6), a staff-only tenant column, or an audit-recorded command? Who records it, and does an approval of one notice version bind a later one (recommended: no)?

## Sources

- Owner decision of 2026-12-02 and the scope: [#5914](https://github.com/DOS/Ludy/issues/5914); the research round: [#932 comment](https://github.com/DOS/Ludy/issues/932#issuecomment-7338872541); the lawyer questions: [#2585](https://github.com/DOS/Ludy/issues/2585) (Meetings M11, which says nothing yet about HR) and [#2536](https://github.com/DOS/Ludy/issues/2536) (HR retention).
- Meetings: [ADR-0047](0047-meeting-notes-audio-and-transcripts.md) (sections 2, 6, 7), [ADR-0055](0055-three-capture-paths-one-meeting.md), `modules/meetings/src/results.ts` (publish), `chat.ts`, `followup.ts`, `deal-update.ts` (the copy patterns), `minutes-link.ts` and `20270326020000_ludy_meetings_minutes_link.sql` (the owner switch and its guard).
- HR: `modules/hr/src` (`recruiting.ts`, `employees.ts`, the manifest), the migrations `20270105050000_crove_hr_recruiting.sql`, `20270409180000_ludy_hr_stage7f_careers_offers.sql` (the candidate policies and the PDPL fields), `20270410010000_ludy_hr_stage8d_offboarding_1on1_pulse.sql` (the 1:1 access helpers and the erase shape), `packages/kernel-contract/src/hr.ts` (`HR_RETENTION_YEARS`), `docs/runbooks/pilot-enable-hr.md`, [ADR-0046](0046-payroll-for-small-teams.md).
- Gates and registries: [ADR-0053](0053-per-org-app-enablement.md), `packages/kernel-contract/src/apps.ts`, `packages/einvoice/src/misa.ts` (`MISA_GATES_DONE`), `packages/kernel/src/personal-data.ts`, `apps/kernel/test/invariant/` (`app-gate-keeping`, `meetings-readers`, `personal-data`, `rls-matrix`, `notes-meeting-links`).
