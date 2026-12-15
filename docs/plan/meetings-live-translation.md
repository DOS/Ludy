# Meetings E5: translating the live preview while a meeting runs (design note)

Status: **design only, nothing built** (issue [#8852](https://github.com/DOS/Ludy/issues/8852), a step of group E in [meetings-integrations.md](meetings-integrations.md) section 7a and its "not now" list in section 8). The build waits for the owner decisions in section 10, recorded on the issue. Facts below were read from the code and ADRs of `dev` on 2026-12-14 (file and line pointers are to that state); every figure that is an estimate says so, and section 11 lists what must be measured before a ceiling is set.

## 1. What this is, and the scope gate ([scope.md](../product/scope.md))

While the recorder's meeting runs, the live pane ("Bản nháp trực tiếp") shows the preview lines the recorder's Vy has transcribed so far. This note designs one more thing in that pane: **under each preview line, a second muted line with its translation, Vietnamese to English or English to Vietnamese**, for a person who runs a call in one language and thinks in the other.

- **Fit.** A one-person company or an SME in Vietnam that sells or buys across the vi/en line (a supplier call, a foreign client) at least monthly. It serves a task a small business already does; it adds no entity model. When fit is unclear the owner decides (section 10).
- **Smallest slice.** One switch in the live pane, off by default, vi and en only, for the recorder, no setup. Nothing is stored (section 5). Section 9 cuts it into slices.
- **AI part named.** The recorder's own Vy translates the new preview lines in small chunks. Every call goes through the AI budget meter before it is made. With AI off the pane works exactly as today (the switch is absent). A person approves the spend: starting the translation is the recorder's click, with the estimate shown (section 4). Code, not the model, decides what is shown (section 6).

## 2. Where the live lines come from, and when a line is final enough to translate

What exists today (ADR-0052 decision 2, [ADR-0055](../adr/0055-three-capture-paths-one-meeting.md) section 2):

| Capture path | Live lines? | How |
|---|---|---|
| Extension (Chrome, Edge) | Yes, if the meeting opted into "Ghi chú trực tiếp" at its consent step | Sends a sealed piece of about 15 seconds as it records (`meetings.live.chunk`, route `POST /api/meetings/:id/live-chunk`) |
| In-app recorder | Yes, same opt-in, same route | Same pieces |
| Ludy Desktop | Yes, same opt-in, same route (`apps/desktop/src/server-api.ts`) | Same pieces |
| Upload of a file, platform import | **No** | After the fact: no pieces, no live pane. The after-the-fact translation of a stored transcript is E2, already built |
| Bot (ADR-0052 L4b) | Partly built behind `MEETINGS_BOT` (off by default): `meetings.bot.start`, `meetings.bot.chunk`, route `POST /api/bot/chunk`, which writes the same sealed pieces and rows as `meetings.live.chunk` | Out of scope here; a bot meeting's live lines would be translatable by the same path |

The pipeline (read from `modules/meetings/src/live-run.ts`, `live-notes.ts` and `packages/kernel-contract/src/meetings.ts`):

1. The recorder's Vy transcribes one **window** of pieces per run (`LIVE_WINDOW_PIECES = 2`, so one or two pieces of about 15 seconds). The run result is a private row (`member_vy_result`).
2. The open pane polls every `LIVE_POLL_MS = 10 s`. Its tick (`meetings.live.tick`, the recorder's own action) copies the finished window into `ludy_meetings.live_line` rows and starts the next window. A silent piece is stored as a line with empty text that is never shown.
3. ADR-0052 sets the target of about 30 seconds behind the speech; the code comment says a line is never more than about one window behind.

**When is a line final?** As soon as it is copied, with one caveat. The tenant login role has no UPDATE on `live_line` (a `REVOKE UPDATE` in migration `20261229020000`, whose schema and role names were renamed to `ludy_meetings` and `ludy_tenant` by `20270315090000`), so no ordinary command edits a line. Two paths do change a line's text **in place**: the personal-data erasure (`ludy_meetings.personal_erase`, `UPDATE ludy_meetings.live_line`, migration `20270412060000`; `packages/kernel/src/personal-data.ts`) and the recorder's redaction (`clearLiveLines` in `modules/meetings/src/redact.ts`, which deletes each line that holds text and writes it again with the same `seq` and empty text). Lines go entirely when a non-empty batch transcript replaces the preview (`replaceDraft`, `transcript.ts`), when the meeting is deleted or the org purged, at the 30-day draft expiry (`20261230010000`), and on the bot's stop path (`bot.ts`). So the translator reads text that is stable in normal use, and every part it keeps is **keyed by the line's `seq` and a hash of the line's text** (as E2's parts carry `h`, `lineHash`): a part whose hash no longer matches the line it sits under is dropped, never shown under a blanked or redacted line. What can also be wrong is the **cut**: a 15-second piece can end mid-sentence. The design therefore translates **a chunk of the newest lines as a whole**, never one piece alone, and sends the line before the chunk as read-only context (not translated again).

Expected delay of a translation behind the speech: the line's own delay (about 30 s, up to about 40 s with the 10 s poll) plus the wait for the next chunk (at most the cadence, section 4) plus one model call (an estimate of a few seconds; the call has a 60-second deadline, `SUMMARY_TIMEOUT_MS` for E2 and `TRANSLATION_TIMEOUT_MS` for E1, both 60,000 ms). **About 45 to 90 seconds behind speech.** That is a reading aid, not subtitles; the pane says so. To be measured in slice A (section 11).

## 3. Model path

Reused from E2 (`modules/meetings/src/translate-run.ts`, `apps/kernel/src/member-vy-ports.ts` `runTranscriptTranslation`, ADR-0049 stage A), with one different input (live lines instead of transcript lines):

1. The recorder's click starts a **foreground run of their own member Vy** (`kernel.member_vy.run.start`, which checks `vy.use`, the org, module and agent kill switches, the operator's global AI switch (`packages/kernel/src/member-vy.ts`) and the budget, and binds the run to the meeting). A refusal makes no read and no call.
2. A query in the recorder's own context reads the newest live lines that have no translation yet (a sensitive read, one audit row naming the meeting, no text).
3. The chunk goes to the model **outside any transaction, through the member's own meter, which admits it on its projected cost before the call** (`chunkExpectedUsage`; a chunk that would pass a hard-stop budget is refused before the call). The model gets no tools and no output schema; its answer is text that code parses and prunes.
4. Each translated line is checked in code (section 6), the checked parts are stored with `kernel.member_vy.result.store` in the member's own session, and the pane reads them back with a query of the member's own.

**Feature key.** The issue names `meetings.translate`. This note recommends a **separate key, `meetings.translate_live`**, for slice A, for two reasons that the code supports. First, no migration is needed for it: a meeting delete drops **every private Vy result bound to the meeting, whatever its feature** (`20270412020000`, replacing the older hand-kept feature list; the newest body is in `20270505130000`: `DELETE FROM member_vy_result WHERE subject_type = 'meeting' AND subject_id = OLD.id`), provided the runs use `subjectType: 'meeting'` as E2's do. A new key is four TypeScript registry entries (`packages/agent/src/member-vy/features.ts`, `ports.ts`, `packages/agent/src/meter.ts`, `packages/kernel/src/member-vy.ts`), none of them a protected path or shared core, plus whatever test pins the list (found by search in slice A). Second, it avoids the collision of sharing `meetings.translate`: a member has **one run per feature at a time** (`TRANSLATE_RUNNING`, 409), so with the shared key a live chunk being translated would make the same member's "translate the summary" or "translate the transcript" click on another meeting fail for those seconds, and the other way round. A separate key also keeps live translation from cutting off a transcription, a summary or live notes (the rule of #3029 that gave each feature its own key). If the owner prefers the shared key, slice A works with it unchanged and decision 7 says which collision is accepted.

**Chunking.** The live chunk reuses `planTranscriptChunks` and `lineWeight` (`packages/agent/src/member-vy/meeting-translation.ts`) with a smaller byte bound than the stored-transcript chunk (`TRANSCRIPT_CHUNK_BYTES = 4500`): proposed **about 1,500 bytes, at most one chunk per call**, so a call is short and a refusal loses little. If a lull produces fewer lines than the bound, the chunk is sent when the cadence elapses; an empty chunk is never sent.

The cadence and the limits are in section 4.

## 4. Cost per meeting hour, and the rate limits

**What the config says.** Prices are not in the repository: `.env.example` and `docker-compose.yml` read `AI_PRICE_INPUT_PER_MTOK`, `AI_PRICE_OUTPUT_PER_MTOK` and `AI_PRICE_AUDIO_PER_MIN`, all defaulting to `0`; the deployment sets them in the price unit it chooses, and `aiCost` (`packages/agent/src/meter.ts`) multiplies tokens by them (with prices 0 only the page limit bounds use). So this note gives **tokens per meeting hour and a formula**, which hold at any price, and a worked example at **placeholder prices that are not a quote**. The real figure for the pilot is the owner's price times the measured tokens (section 11).

Sizing. One hour of Vietnamese speech is about 20 chunks of 4,500 bytes of numbered JSON, the repository's own sizing for E2 (`TRANSCRIPT_TRANSLATE_CHUNK_BYTES`: "a one-hour Vietnamese transcript is about twenty of them"), so up to about 90 KB of source text per hour. The meter admits and the estimate shows a call by **`chunkExpectedUsage`** (`packages/agent/src/member-vy/meeting-translation.ts`): input about bytes / 2.5 tokens (0.4 token per byte) plus 300 tokens per call, output about 1.5 times the source tokens plus 50 per call. That makes the source about 36,000 tokens per hour, and, per cadence:

| Cadence | Calls per hour | Input tokens per hour | Output tokens per hour | Example cost at 1 per M input and 4 per M output (placeholder) |
|---|---|---|---|---|
| A chunk every 30 seconds | up to 120 | about 72,000 | about 60,000 | about 0.31 units |
| A chunk every 60 seconds (proposed default) | up to 60 | about 54,000 | about 57,000 | about 0.28 units |

These are the **projected** (admission) figures, a conservative upper bound: an English answer is usually shorter than 1.5 times its Vietnamese source in tokens. A lower guess, at 0.45 token per byte of source, an answer of 0.7 times the source and about 700 instruction tokens per call, gives about 82,000 to 124,000 input and 30,000 to 33,000 output tokens per hour, about 0.20 to 0.26 units at the same placeholder prices. The truth lies between and is **measured in slice A** (section 11); the estimate shown to the recorder uses the estimator's figures, so it never under-promises.

Formula: `cost per hour = input / 1,000,000 x AI_PRICE_INPUT_PER_MTOK + output / 1,000,000 x AI_PRICE_OUTPUT_PER_MTOK`. The call counts are an upper bound: a quiet hour sends fewer chunks. The live **transcription** already running under the same opt-in is priced by audio minutes (`AI_PRICE_AUDIO_PER_MIN` x 60 per hour) and is not part of these figures; translation adds tokens on top of it.

**Existing limits that apply (read from the code).**
- The AI budget meter (the org's `AI_DEFAULT_MONTHLY_BUDGET`, the kill switches) admits each call on its projected cost, per feature key.
- A member has one run per feature at a time (`TRANSLATE_RUNNING`).
- A request-rate ticket per member and per org, one at a time for a member (`DraftBudget`, `apps/kernel/src/ai-draft-limit.ts`; the E2 transcript translation has its own, `draftBucket(20, 60)` in `rpc.ts`, that is 20 requests a minute per member and 60 per org, divided by the API replicas).
- The 24-hour org usage limit for AI cost (`packages/kernel/src/usage-limits.ts`) counts AI cost rows that have no feature or that belong to finance or conversation (the filter at line 65), so calls of a meetings feature are not in that sum; the monthly meter bounds them.

**New limits proposed.** (1) Its **own** request bucket, `draftBucket(4, 20)` (4 a minute per member, 20 a minute per org), apart from every other draft so live translation never makes a reply draft wait; at a chunk every 30 to 60 seconds a member uses 1 to 2 a minute, so the org cap fits about 10 to 20 meetings translating at once, far above an SME. (2) A **floor between chunks** of 20 seconds whatever the poll does. (3) A **per-meeting cap**: the translation stops by itself at the end of the live notes, when the batch transcript replaces the preview, or when the live capture window ends (`LIVE_CHUNK_WINDOW_SECONDS`, 4 hours 15 minutes), and says so; the kernel's own 4-hour cap on any run and the feature's 30-minute run expiry (`expiryMinutes` in `packages/kernel/src/member-vy.ts`) bound each single chunk's run. (4) A **per-meeting call ceiling** (proposed 300) so a stuck loop cannot spend past it. (5) The estimate (calls, tokens and, when prices are set, cost for one hour) is shown **before** the click, as E2 shows its estimate before its click (`status.estimate` in `member-vy-ports.ts`). The numbers for (1) to (4) are the owner's to confirm (section 10).

## 5. Who sees a translation, where it is kept, and how it goes

- **Who.** Only the **recorder**, who is also the only member who sees the live pane and the only one who can start it. Not another member, not an owner or admin, not a reader of the meeting (the preview itself is the recorder's alone: `live_line` has recorder-only policies). This is stricter than E1, where any reader may translate what they read.
- **Where it is kept.** **Nowhere in a module table.** The checked parts live only in the run's own private result row (`kernel.member_vy_result`, the member's alone under RLS, 30-day `expires_at`, `member_vy_results_expire`), and the pane holds what it fetched in the page's memory. Slice A adds **no table, no column and no migration**. This follows the display-only precedent of ADR-0049's accepted decision "as display only": shown to the member who asked, nothing published, mailed or written into a table by it. A reload of the page loses the shown translation; it comes back as the pane asks for the lines again (a re-translation costs a call, so the pane keeps the already fetched parts in memory, keyed by `seq` and the line's text hash, and only asks for lines newer than its last; it drops a part whose line changed or was blanked by a redaction or an erasure, and drops all of them when the pane's status says the preview is gone). If pilot users reload often, slice D can add a stored column (a migration, protected, with the erasure proofs below).
- **No other reader.** A live translation creates no task, mail, post, webhook, search hit, export or summary input (as E1 and E2). The notes it never reaches include the running live notes, the minutes and the follow-up.
- **Erasure.** Both sources already go with the meeting, with the personal-data erasure and with the org purge, with one difference between the two paths:
  - **The preview lines.** Deleted with the meeting (FK cascade), by the org purge (`20261229030000`), by the 30-day draft expiry (`20261230010000`), by a batch transcript that replaces them, and on the bot's stop path. The personal-data erasure and the recorder's redaction do not delete them but **rewrite the text in place** (section 2); the erasure waits for the 24-hour notice for a meeting the owner cannot read and applies the short-number rules (`apps/kernel/test/meetings-personal-erase.db.test.ts`, the case "redacts live_line.text in-place ... 24h notice + short-number rules (#6004)").
  - **The translation results.** `member_vy_result` rows bound to the meeting are deleted with the meeting whatever their feature (`20270412020000`, `20270505130000`), expire after 30 days (ADR-0049), are purged 30 days after a member is removed (`member_vy_member_data_purge`) and are deleted by the org purge. The personal-data erasure drops them for the meetings whose live lines it rewrote (`personal_erase` counts the rewritten live lines, and `packages/kernel/src/personal-data.ts` passes those meetings to `ludy_meetings.erase_drop_private_results`, `20270411150000`); the redaction drops the meeting's private results too (`kernel.member_vy.subject_results.drop`, from `redact.ts`). What these server-side drops do not reach is the page's memory, which is why a part is dropped when its line's hash changes (section 5, storage bullet).
  Slice C adds the **proofs** as DB tests (delete the meeting, erase a value that a live line held, redact the meeting, purge the org, remove the member: in each case the live translation result is gone and no translated text of the erased value remains readable), so the claim does not rest on this paragraph.
- **What leaves the meeting.** The text of the live lines (what the participants said, as transcribed) goes to the same provider as the live transcription, `AI_BASE_URL`, and nothing new leaves: no audio is sent by this feature. The consent step's "Ghi chú trực tiếp" notice already covers sending the audio to that provider; whether its wording also covers sending the **resulting text** for translation is a question for the lawyer track ([#2585](https://github.com/DOS/Ludy/issues/2585), [#62](https://github.com/DOS/Ludy/issues/62)), a person-only item (decision 6).

## 6. Deterministic checks (reused, and what is shown when one fails)

Reused unchanged from E1 and E2, per line, in code, in `packages/agent/src/member-vy/meeting-translation.ts` (`checkSegment`, `checkTranslation`) with `packages/agent/src/member-vy/meeting-translation-order.ts` (`refuseMoved`, #7155: it refuses text that moved to another line, judged by names, terminal punctuation and length, and only ever refuses) and, in `packages/agent/src/`, `meeting-translation-dates.ts` and `translation-negation.ts`. The stricter **echo** check of #7168 (the model echoes the start of each source line) is **not built yet** (open, `docs/plan/meetings.md` row #7175); slice A uses what exists, and a live chunk, being short, is where the echo would help most, so if #7168 lands first it is reused.



- **Refusals** (the translation is dropped and the original shows with a fixed word): `MISSING`, `EMPTY`, `TOO_LONG`, `UNCHANGED` (the model returned the source; for a Chinese, Japanese or Korean target also text that is mostly not in that script), `INVENTED_NUMBER` (a number, amount, decimal or money phrase the source does not hold), `CONTACT_ADDED` (an email, phone or link the source does not hold, a hidden control character, a prompt-markup leak, or any directive for the reader or an agent to act, which is refused whether or not the source has one), `NEGATION_CHANGED`.
- **Warnings** (the translation shows with a flag): `NUMBER_DROPPED`, `NAME_ADDED`, `DATE_CHANGED`.
- The organization's glossary reaches the call only for the recorder (already the rule in `runTranscriptTranslation`), which is who this feature is for.
- A model answer is tainted data: it never becomes an instruction, and no check passes a line the code refused.

**What the pane shows.** A passed line: the muted translation under the line. A warned line: the translation with the same small flag E2 shows. A refused line: **no translation, the original only, with the fixed word** (for example "chưa dịch được: số không khớp"), so a wrong figure is never shown as a translation. A failed chunk (timeout, provider, budget): a single status line under the switch ("Vy tạm dừng dịch: ..."), the preview and the recording **unaffected**, and the next chunk tries again, as the live notes behave today. A budget stop turns the switch off with the same words the live notes use. Nothing about a refusal is logged but its code.

A live line is short and often cut in the middle of a sentence, so the checks will refuse more lines than they do on a stored transcript (`UNCHANGED` on a one-word line, `NEGATION_CHANGED` on a clipped clause). That is acceptable and visible; slice A measures the refusal rate on the sandbox model before the owner sets the default (section 11).

## 7. The live screen layout, next to live quick notes and bookmarks ([#8827](https://github.com/DOS/Ludy/issues/8827))

Where the pieces are:

- The **web live pane** (`apps/app/src/components/meeting-live.tsx`, mounted in `apps/app/src/routes/meeting-detail.tsx`) is shown to the recorder of a meeting that opted into live notes. It polls every 10 s and lists the preview lines; the running notes refresh every 5 minutes (`LIVE_NOTES_MS`).
- #8827 puts 1-click `[mm:ss]` bookmarks and one-line quick notes on the **Ludy Desktop floating pill** and the **Chrome extension's active recording view**, writing to `ludy_meetings.meeting_note` through a write-only `meetings.notes.append`; the extension keeps only a local in-session list and **never reads server notes**.

Proposed layout for translation: inside the web live pane only. One switch in the pane header (off by default, with the estimate), and under each preview line a second muted line with the translation or the fixed word. **No change** to the desktop pill, the extension popup, `meetings.notes.append`, `meeting_note` or the notes area of the meeting page. The two features meet in no file of the other and in no table: this feature changes `meeting-live.tsx` and the contract and module of live translation; #8827 changes `apps/desktop`, `apps/extension`, `modules/meetings/src/notes.ts`, `auth-extension.ts` and its own tests.

Agreed with the #8827 owner: a question was asked on [#8827](https://github.com/DOS/Ludy/issues/8827#issuecomment-7711054245) (po:agy) on 2026-12-14 with three points to confirm, and the #8827 PO answered the same day ([the answer](https://github.com/DOS/Ludy/issues/8827#issuecomment-7711103393)), confirming all three:
1. #8827 touches **zero files** of `apps/app/src/components/meeting-live.tsx` or `meeting-detail.tsx` and does not plan to render quick notes or bookmarks inside the live pane's line list.
2. The `[mm:ss]` quick notes and bookmarks append write-only into `ludy_meetings.meeting_note` (`meetings.notes.append`) and are read back **in the recorder's private notes area only**, never interleaved with live preview lines, so translated lines and bookmarks never compete for the same row.
3. **No control is added or planned in the web live pane header** next to "Ghi chú trực tiếp"; all of #8827's new capture controls live on Ludy Desktop's floating recording pill and the Chrome extension's active recording popup.

So slice B (the pane) has no open dependency on #8827. If a later change of either feature wants the pane's header, the translation switch moves into the pane's footer; it has no other dependency on that choice.

## 8. Phone, keyboard and screen readers

The pane is used on a laptop beside the call and on a phone in a meeting room. The switch is a labelled control with a 44 px target; the translation line is plain text in the reading order directly after its source line, marked with the language (`lang` attribute) so a screen reader switches voice; a refused line's fixed word is text, not colour alone; the status line is a polite live region that announces a stop, not each new line (a live pane that announces every line is unusable). New copy is vi first with en, each within the 140-character inline limit, with longer rules in an info popover.

## 9. Protected paths and the slice plan

Nothing on the protected list is needed by slices A, B, C and E, with a separate key or with the shared one. What each slice touches (the authoritative list is `tools/ci/protected-paths.mjs`; "shared core" is the list in [product-owner-config.md](../product-owner-config.md#shared-core-review)):

| Slice | Size | What | Touches | Protected? |
|---|---|---|---|---|
| A. Server path | M | `meetings.live.translate_start` (recorder only, R2: the click that spends, with the estimate), the source query for the newest live lines (sensitive, audited), `meetings.live.translate_get` (the member's own checked parts, mapped to live line `seq`), the route that cuts the chunk and calls the model through the existing meter, the request bucket, the stop rules; contract zod schemas | `modules/meetings/src/live-translate.ts` (new), `packages/kernel-contract/src/meetings.ts` (or a new file), `apps/kernel/src/member-vy-ports.ts`, `apps/kernel/src/rpc.ts`, `modules/meetings/src/manifest.ts`, the four registries of the new key (section 3), tests (DB tests with a fake model, no real call) | No (no migration, none of the listed paths), **provided it adds an RPC method in `rpc.ts` as E2 does and no route in `http.ts`**, which is protected; an independent security review is still advisable for the audit and the recorder-only rule |
| B. The pane | S to M | Switch, estimate, muted lines, flags, status line, vi and en words, keyboard and phone checks, component tests | `apps/app/src/components/meeting-live.tsx`, `apps/app/src/i18n/messages/{vi,en}.ts`, tests | No. No open dependency on #8827 (answered, section 7) |
| C. Erasure and purge proofs | S | DB tests: meeting delete, personal erasure of a value in a live line, org purge, member removal; no new code if slice A reused the key | `apps/kernel/test/*.db.test.ts` | Ordinary tests; any new file under `test/invariant/` would be protected |
| D. Optional: stored translations, for a reload | M to L | A stored column or table so a page reload keeps the translation, with the erasure and purge proofs for it | `supabase/migrations/` (a migration: always protected; a function in `ludy_kernel` is also shared core), the module code, the erasure tests | **Yes**, with the line PO's security review (and the Platform PO's if a `ludy_kernel` function changes) |
| E. Cost report | S | Count of translated lines and calls per meeting in the usage view, no text | `apps/kernel`, `apps/app`; possibly the `org_usage` read | No |

Order: A, then B and C together, then E; D only if pilot users reload often and the owner agrees (section 10).

## 10. Owner decisions needed before the build

Each: what is decided, why it matters, the options, the recommendation first, what happens without an answer.

1. **Build it at all, and when.** Why: the build is about two M-sized slices plus the pane. Options: build after A3 and E4 follow-ups (recommended, no hurry: the stored-transcript translation E1 to E4 already serves the after-the-call need); build now; leave in the Icebox. Without an answer: it stays in the Icebox.
2. **Cost ceiling.** Why: it is continuous spend on a long call. Options: a per-meeting ceiling of 300 calls and the 4-hour cap (recommended, section 4) with the estimate shown before the click; a per-org monthly sub-budget for live translation; none beyond the org's monthly budget. The owner also sets the real `AI_PRICE_*` for the pilot so the estimate shows a figure. Without an answer: the monthly meter only, no per-meeting ceiling, so the first build does not ship.
3. **Default off, and who may turn it on.** Recommended: off for every meeting, a recorder's click per meeting (R2, with the estimate), vi and en only. Option: an org-level switch the owner or an admin must turn on first (more control, one more setting for a one-person company). Without an answer: per-meeting click only.
4. **Which plans or editions.** Ludy core has no plan concept; if Ludy Cloud sells it as a metered add-on that is a Cloud-layer decision, not this repository's. Recommended: no plan gate in core; Cloud decides separately.
5. **Languages.** Recommended: vi and en only (Chinese, Japanese and Korean stay behind the native-reader check of E3 and its flags). A longer language list is a later step.
6. **Consent wording (a lawyer, not an agent).** Does the "Ghi chú trực tiếp" notice cover sending the transcribed text of the live lines to the AI provider for translation (no new recipient, no audio)? Recommended: ask the lawyer in [#2585](https://github.com/DOS/Ludy/issues/2585) with the next wording batch; the build does not need to wait if the answer is "covered", and does if it is "needs new wording".
7. **The feature key.** Recommended: a separate key `meetings.translate_live` (no migration, no collision with the E1 and E2 clicks, its own place in the meter). Option: reuse `meetings.translate` (as the issue says), accepting that a live chunk and a summary or transcript translation of the same member refuse each other for a few seconds. Without an answer: the separate key, because it costs nothing extra.

Who acts: decisions 1 to 5 and 7, the owner (through the Meetings PO); decision 6, a lawyer; the price in decision 2, the owner (a person-only value in the pilot's environment).

## 11. What has not been verified, and what slice A must measure first

- The **delay** (section 2) and the **tokens per hour** (section 4) are estimates from the repository's own sizing and constants. Slice A measures, on the sandbox model and then the pilot model: the real delay from speech to translation, bytes and tokens per call, calls per meeting hour, and the refusal rate of the checks on live lines.
- A query handler can read the run's result row: `readRunBody` in `modules/meetings/src/summary.ts` already accepts a `QueryContext` and calls `kernel.member_vy.result.get`, which is a `defineQuery`. So `meetings.live.translate_get` can be a query (R1 read, recorder only, sensitive so each read leaves an audit row).
- The behavior of the extension and desktop senders when the network drops (pieces sent late) is the live notes' existing behavior; this note adds nothing to it. A late piece produces a late line and so a late translation, never a reordered one (lines are ordered by `seq`).
- The meaning of a translation of the **speaker label**: lines carry a speaker label when the source has one; the label is never translated (a name), which E1 and E2 already do.
- Whether the live pane should show the translation **instead of** the original on a narrow phone (a toggle) is a layout question for slice B, not decided here.
