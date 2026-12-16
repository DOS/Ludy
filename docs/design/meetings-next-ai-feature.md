# Meetings: the next AI feature, customer voice in sales calls or asking across many meetings

> Design note for the owner. Docs only: nothing is built or decided by this note. Issue [#9167](https://github.com/DOS/Ludy/issues/9167), Meetings line, 2026-12-16. Every claim about the code gives a file (and a line where one helps); the code is `dev` at `61275efce`. A claim that cannot be checked from the repository is marked **not verified**.

## Tóm tắt cho chủ (Vietnamese summary)

- **Cả hai ý đã có bản đầu** (xem mục 1, có số issue và đường dẫn tệp). "Hỏi qua nhiều cuộc họp" đã làm xong (A3 #3161, A3b #4815, A3c #5980: hộp "Hỏi về các cuộc họp", tối đa 40 dòng từ 8 cuộc họp, mỗi câu trả lời dẫn số dòng, có mã kiểm tra, không lưu gì). "Tiếng nói khách trong cuộc gọi bán hàng" đã có hai nửa: nhận định từng cuộc gọi (L26 #4920: mối lo, tín hiệu mua, bước tiếp theo, mỗi mục dẫn một dòng bản ghi, chỉ người ghi thấy, không lưu) và "Khách nói gì tháng này" (L51 #9050: gom từ biên bản đã công bố của 30 ngày, không đọc bản ghi). Vì vậy ghi chú này so sánh **bước tiếp theo** của mỗi ý, không phải làm từ số không.
- **Khoảng trống thật:** (b) hỏi không có khung thời gian, bị chặn ở 8 cuộc họp và 40 dòng, tìm theo từ khóa; (a) không lưu gì nên không gom được nhiều cuộc gọi, và chỉ người ghi, chỉ cuộc họp gắn với deal đang mở mới chạy được.
- **Mỗi bước tiếp theo buộc chủ quyết một vấn đề riêng tư** (mục 2.3 và 3.3): lưu nhận định AI về khách sau cuộc gọi; đọc dòng bản ghi thay vì biên bản đã công bố cho "khách nói gì"; nâng giới hạn 8 cuộc họp và 40 dòng của câu hỏi. Những quyết định này của chủ, ghi chú chỉ nêu lựa chọn.
- **Đề xuất của tôi:** làm (b) trước, lát đầu là "hỏi về một khách hàng có khung thời gian" (đúng ví dụ của chủ), cùng một lần gọi mô hình, không lưu gì, không cần migration. Phần (a) chỉ đáng làm khi chủ trả lời câu hỏi chặn: có được lưu nhận định do AI rút ra về khách hàng sau cuộc gọi hay không (mục 6, câu 1).
- **Chủ cần quyết:** mục 6 (đánh dấu "chặn" là chưa quyết thì chưa làm được lát đầu).

## 1. Already built, with issues and files

Both candidates are partly built. This is what is on `dev` today, before any option; the owner's two ideas are in sections 2 and 3.

| Piece (issue) | What it does today | Where | Limits that matter here |
|---|---|---|---|
| Search across meetings (L2, #2589; one stage for the recorder, L2b, #4940) | Folded keyword search over the transcript lines the caller reads; no model; works with AI off | `modules/meetings/src/search.ts`, `supabase/migrations/20270326240000_ludy_meetings_search_one_stage.sql`; plan `docs/plan/meetings.md:244-245` | All words required, each a word prefix (`packages/kernel-contract/src/meetings.ts:825`). Input is `q`, `limit`, `offset`, `label` only: **no date window and no customer filter** (`meetings.ts:830-836`). Newest meeting first (migration lines 48 and 107). The search command pages at most 200 hits (`meetings.ts:828,833`, `search.ts:127-128`). The definer's early path looks at most 300 meetings and 40 readable ones (migration lines 52 and 60); a fallback path without those limits follows (lines 85-108) |
| Ask across meetings (A3, #3161; this meeting, A3b, #4815; one customer, A3c, #5980) | The member's own Vy answers one question from transcript lines; every sentence cites numbered lines; code checks it; nothing stored | `modules/meetings/src/ask.ts`, `packages/kernel-contract/src/meeting-ask.ts`, `packages/agent/src/member-vy/meeting-ask.ts`; plan `docs/plan/meetings-integrations.md` section 4.2 | At most 40 lines from at most 8 meetings (`meeting-ask.ts:14-15`). **Unscoped ask:** the question is cut to at most 6 significant words (`askKeywords`, `meeting-ask.ts:100`) and the search is asked in passes (all words, the three strongest, each alone; `meeting-ask.ts:111-120`), first page only: up to 40 hits on the first pass and 15 on each single-word pass (`ask.ts:188-196`). **Customer ask (A3c):** no search at all; the 8 newest meetings linked to the party or deal that the caller reads, then the lines of each (`ask.ts:135-168`). The answer is 2 to 6 sentences; one call is estimated at 6,800 input and 600 output tokens (`meeting-ask.ts:22`). `target` is a party, a deal or an Inbox thread (`meeting-ask.ts:32`), shown on the contact and deal pages (`apps/app/src/components/linked-meetings.tsx:53`) |
| Sales call insights (L26, #4920) | On the recorder's click, Vy extracts up to 5 concerns and objections, 5 buying signals and 5 next steps with owners from one call's transcript; each item cites transcript line ids; customer talk share is computed by code | `modules/meetings/src/sales-insight.ts`, `packages/kernel-contract/src/meeting-sales-insight.ts`, `packages/agent/src/member-vy/meeting-sales-insight.ts`; plan `docs/plan/meetings.md:279` | One meeting, linked to an **open** CRM deal; **recorder only** (others get 404); a transcript over 120,000 bytes is refused with `SALES_INSIGHT_TOO_LONG`, not cut (`packages/agent/src/member-vy/meeting-sales-insight.ts:29,615-616`); stored nowhere (the run's result row holds counts only); the deal is never changed. No "needs" bucket: the answer has `concerns`, `buyingSignals`, `nextSteps` (`meeting-sales-insight.ts:72-74`) |
| Customer voice (L51, #9050) | "Khách nói gì tháng này": one click, Vy rolls up what customers keep raising (up to 6 themes) from the **published minutes** of the last 30 days; themes cite numbered facts; code counts the meetings behind a theme | `modules/meetings/src/customer-voice.ts`, `packages/kernel-contract/src/meeting-customer-voice.ts`, `packages/agent/src/member-vy/meeting-customer-voice.ts`; plan `docs/plan/meetings.md:298` | Window 30 days, at most 40 meetings, at most 12 facts a meeting and 60 in all (`meeting-customer-voice.ts:18-22`); **no transcript is read**, and the model gets a meeting number and the day, not a title; works with AI off as a code-only list of tracked words; about 3,500 input and 450 output tokens (`meeting-customer-voice.ts:30`) |
| Keyword trackers (L22, #4818) | An owner or admin keeps up to 20 words; code counts them per meeting and per week; no model | `modules/meetings/src/tracker-count.ts`; plan `docs/plan/meetings.md:271` | Code only; reusable to count a theme without a model |
| Other roll-ups across meetings (weekly digest, L9, #3949; project status, L52, #9051) | Facts read by code from published minutes, one call, checked answer | `packages/agent/src/meter.ts:186,192`; plan `docs/plan/meetings.md:257,301` | Same pattern as customer voice |
| The meter and the switches | Every call is a feature key with a budget line, a kill switch and `vy.use`; the cost is shown before the member asks | `packages/agent/src/meter.ts:180-192,744`; `modules/meetings/src/ask.ts` (`vyReason`) | Prices are the deployment's: `AI_PRICE_INPUT_PER_MTOK` and `AI_PRICE_OUTPUT_PER_MTOK` default to `0`, counted and not priced (`.env.example:180-181`) |

What is shared by all of them: they run as the **member's own Vy** (ADR-0049 stage A, `docs/adr/0049-member-scoped-vy.md`), read only what the asker reads, store nothing of the answer, and let code, not the model, decide what shows.

## 2. Candidate (a): customer voice in sales calls

### 2.1 What the owner described, and what is missing

The owner's wording: pull a customer's needs, objections and buying signals out of a sales meeting, each item grounded in a cited transcript line. **L26 already does this for one call** (objections as `concerns`, `buyingSignals`, and `nextSteps`, each with `lineId` citations: `meeting-sales-insight.ts:19-36`). The gaps:

1. **One call at a time, and nothing is kept.** Because the result is stored nowhere, there is nothing to roll up across calls. L51 is the only cross-meeting view and it reads minutes, not transcript lines, so its themes cite minute facts, not what the customer said.
2. **Who and which calls.** Only the recorder, only a meeting linked to an open deal (`modules/meetings/src/sales-insight.ts` header). A closed deal, a first call before a deal exists, or a colleague who reads the meeting get nothing.
3. **No "needs" bucket**, and **not verified:** how well the three buckets fit real Vietnamese sales talk. No question set for these features exists (section 4.4).

### 2.2 Options for the next slice

| Option | What it adds | Needs | Weight |
|---|---|---|---|
| a-1 tweak L26 | A "needs" bucket, and a call may be analysed when linked to a customer (party) and not only to an open deal | Contract and agent changes (`meeting-sales-insight.ts`, `member-vy/meeting-sales-insight.ts`), UI card, tests; no migration, no new data | Small |
| a-2 keep what a call found | The recorder saves a call's insights (a person's click, so a person approves the AI output); a later roll-up per customer or deal cites saved insights | A **new table** (tenant table with `org_id`, `PRIMARY KEY (org_id, id)`, RLS through `apply_tenant_rls`), a command through `Runtime.execute()`, retention with the meeting's text date, personal erase, org purge, redaction; a migration (protected path) | Large, protected path |
| a-3 roll-up without storing | Re-run L26 over many calls on demand | Cost multiplies by the number of calls. The repo's own estimator for one call is the transcript characters divided by 3 plus 1,800 input tokens and 1,200 output tokens (`salesInsightExpectedUsage`, `packages/agent/src/member-vy/meeting-sales-insight.ts:604-608`): at the 120,000 byte cap about 40,000 input tokens, so 10 calls at the cap is on the order of 400,000 input tokens (arithmetic from the cap, **not measured**; a typical call is shorter) | Not recommended |
| a-4 customer voice from transcript lines | L51's roll-up reads transcript lines instead of published minutes, so a theme cites what the customer said | Reading up to 40 meetings of transcript is far over one call (a call takes at most 120,000 bytes), so it needs a retrieval step first (the L2 search or tracked words), which makes it a kind of (b); a line-level contact guard, because the minutes guard (`meeting-fact-guard.ts`) is built for minute facts | Large |

**Privacy decisions each option forces (the owner's to make):**

- **a-1:** none for the "needs" bucket. Analysing a call linked to a customer but not to a deal widens which transcripts go to the model provider (calls with no open deal).
- **a-2 (keeping sales-insight output so it can be rolled up; today it is stored nowhere):** (1) that AI-derived text about a customer is kept at rest (ADR-0049 stage A keeps results counts-only today); (2) who may read a saved insight: the recorder only, the deal's readers, or every reader of the meeting; (3) how long it lives: with the meeting's text date, or longer; (4) that redaction, a delete, a personal erase and an org purge must reach it, and that the in-flight limit of ADR-0049 does not apply to data at rest; (5) that saving is the recorder's own click, so a person approves the AI text; (6) whether the org export includes it. **Not verified:** whether the meeting's consent notice covers AI-derived notes kept about the customer; it is a lawyer question (#2585 holds the lawyer questions of M11, `docs/plan/meetings.md`).
- **a-3:** the transcripts of every call of a customer go to the provider in one action; recorder-only means only the caller's own calls.
- **a-4 (reading transcript lines for customer voice instead of published minutes):** (1) the roll-up then reads lines of up to 40 meetings that the member reads, including lines no one wrote into published minutes; (2) contact details in transcript lines reach the provider, since the minutes guard that keeps them out does not apply (section 4.1); (3) speaker labels, which are names of customers, travel with the lines; (4) the recorder's draft lines versus the published ones: a reader gets published lines only, the recorder gets their working draft (`search.ts` header, #4940), so the roll-up would differ by reader.

### 2.3 Smallest first slice worth shipping

a-1 (a small tweak) is the smallest, but it adds little. The first slice that would change what a salesperson can do is **a-2 with a roll-up per deal**: the recorder keeps a call's insights, and the deal sheet lists them with their cited lines. It cannot start before the privacy decisions of a-2 are made (question 1).

- **Data:** one new table of saved insights (kind, text, cited segment ids, meeting, deal), tenant rules as above.
- **Model calls:** none new at first (L26 already makes the call); a roll-up per deal would later add one call over saved insights, which are short.
- **UI surface:** the L26 card on the meeting page gets "Lưu nhận định"; the deal sheet gets a list (`apps/app/src/routes/meeting-detail.tsx:677`, `apps/app/src/components/linked-meetings.tsx`).
- **AI part named:** Vy extracts the items (as L26 does); a person approves by saving; the core (the deal sheet list of saved items) works with AI off.
- **Tests and invariants it must keep:** a reader who does not read the meeting sees no saved insight (RLS on the new table, a DB test and an invariant case); an erase or a redaction removes the saved text; a saved item still cites a segment that exists; the deal is never changed (as L26 today); AI off keeps the list readable.

## 3. Candidate (b): asking across many meetings

### 3.1 What exists, and what "many" breaks

A3 is built: a question box above the meetings list (`apps/app/src/routes/meetings.tsx:994`), a box on one meeting (`meeting-detail.tsx:615`) and a box per customer (A3c). What the owner's example needs ("what did customer X say about price this quarter?") and what stops it:

1. **No window.** "This quarter" cannot be said: neither the search nor the ask takes dates (`meetings.ts:830-836`, `meeting-ask.ts` input). The customer ask takes the 8 newest linked meetings (`ask.ts:135-168`), so a recent window works by accident and an older one does not.
2. **Breadth.** At most 8 meetings and 40 lines go to the model (`meeting-ask.ts:14-15`). **For one customer** the 8 are the 8 newest meetings linked to that party or deal (no ranking); the lines are then ranked by how many question words they hold (`pickLines`, `ask.ts:45-55`). **Unscoped**, the search's first page decides, so the meetings are those whose lines the passes found first. In both cases the answer does not say what it left out: the answer shape has only `state`, `errorCode`, `sentences`, `sources`, `hits` and `dropped` (`meeting-ask.ts:62-69`), no field for a cut. Customer voice does have one (`cut`, `meeting-customer-voice.ts:50-53`), so the pattern exists.
3. **Words, not meaning.** The search needs every word of one query as a word prefix, and the ask runs several passes (all words, the three strongest, each alone) so a question that shares one strong word with a line does find lines; a question that shares no word with the lines finds nothing. No embeddings or semantic search exist in the repository (a search for `pgvector` and `embedding` finds nothing relevant).

### 3.2 Options for the next slice

| Option | What it adds | Needs | Cost and risk |
|---|---|---|---|
| b-1a window on the customer ask | A window selector (last 30 days, last 90 days, this quarter, all) on the customer box (A3c); the owner's own example | A date condition on the linked-meetings read in `linesOfTarget` (`modules/meetings/src/ask.ts:151-168`: a `WHERE` on the meeting's start date next to the retention condition); no search involved, no migration | Same single call as today (about 6,800 input and 600 output tokens). The 8-meeting cap still applies inside the window, so the box must say when meetings were left out |
| b-1b window on the unscoped ask | The same selector on the box above the meetings list | The unscoped ask takes only the first page of each pass (`ask.ts:188-196`), so a window means paging deeper into the search (up to its 200 hits, newest first, then filtering by date, no migration) or a date argument on the `ludy_meetings.search_segment_ids` definer (a migration, protected path) | A wide old window can silently miss lines beyond the hits read; the box must say so |
| b-2 two steps | A first call or a code step picks the meetings, a second answers; or one short call per meeting and one call to combine | Per-meeting answers cost one call each: with 20 meetings and a full 40-line context each, about 136,000 input and 12,000 output tokens plus a combine call, against 6,800 and 600 today (arithmetic from the estimate, **not measured**). Needs a cost ceiling per question (question 2) | High cost, more guards (section 4.2), slower (**latency not measured**) |
| b-3 raise the caps | 120 lines from 24 meetings in one call | Linear growth of the input (about 20,000 tokens a call: 120 lines of about 400 characters at 2.5 characters per token, arithmetic) and a worse "lost in the middle" risk: **not verified**, no eval measures it | Medium cost, unknown quality |
| b-4 minutes first | Use the published minutes (cheap facts, as L51 reads them) to pick the meetings, then read lines only from those | Reuses `customer-voice.ts` facts and `search.ts`; two stages | Cheaper than b-2; needs the fact guard (section 4.2) on the first stage |

**Privacy decisions each option forces (the owner's to make):**

- **b-1a and b-1b:** none new about who reads: the window only narrows what the member already reads (row security stays the gate). With a definer argument (b-1b) the protected migration path is touched, which is a review matter, not a privacy one.
- **b-2:** (1) a first-stage answer is AI text read by a second model call, so an injected instruction in a transcript could travel through the first answer to the second call: every hop needs the same checks, and the owner decides whether chained model reads are acceptable; (2) the lines of up to 20 meetings go to the provider for one question; (3) nothing is stored (the intermediate answers must stay in memory).
- **b-3 (widening ask past 8 meetings and 40 lines):** (1) more of the org's transcripts go to the provider in one call than today (data minimisation: at most 40 lines from 8 meetings now), (2) so more customers' contact details and names go with them (question 5); (3) an answer then covers meetings the member may not have opened, which is allowed by the reader rule but is a different product promise from "the lines you found".
- **b-4:** the first stage reads minutes, so the minutes guard applies (no contact detail reaches the model); the second stage reads lines as ask does today, so the same contact-detail question as b-3 applies to its lines.

### 3.3 Smallest first slice worth shipping

**b-1a**: the customer box (on the contact page and the deal sheet) gets a window, the question stays one call, nothing is stored, no migration. What a member sees: a selector next to the box, "Hỏi trong: 30 ngày qua, 90 ngày qua, quý này, tất cả", and a short note under the answer when the window or the cap left meetings out. The AI part: Vy answers from the lines of the customer's meetings in the window, with every check of A3 unchanged; with AI off the plain list of lines in the window shows (`meetings.ask.lines`, as today). It needs one new field in the answer shape (`zAskAnswer`, `meeting-ask.ts:62`) for the note, so the contract changes (not a protected path). **Tests:** a meeting outside the window is never read; the window never widens what the member reads (row security stays the gate); the cap note shows when more than 8 meetings matched; the existing A3 tests stay (`apps/kernel/test/meetings-ask.db.test.ts`). b-1b (the box above the list) is the second step, once the paging question above is settled.

## 4. Risks that apply to both

### 4.1 Privacy across meetings (who may see which meeting)

- **Visibility.** A meeting is `attendees` (default) or `org` (`meetings.ts:49`); the search keeps lines of meetings the caller reads, through the definer and again through row security on every row it returns (`search.ts` header; migration line 56 `is_meeting_reader`). A multi-meeting answer can therefore only quote meetings the asker reads. The recorder reads one stage of their own meeting (draft while one exists), everyone else the published lines (`search.ts` header, #4940). Retention: a meeting past its text date is left out (migration lines 47 and 100). The reader test is `ludy_meetings.is_meeting_reader` (migration lines 56 and 101).
- **Which customer.** Grouping by customer uses the CRM link of the meeting (a party or a deal; `meeting-ask.ts:32`), never the voice. No speaker recognition across meetings exists or is planned (ADR-0047 line 107, `docs/plan/meetings.md:75`, ADR-0055 line 147): a feature that follows "the customer" across calls must keep using the link and never a voiceprint.
- **What the provider sees.** The ask lines and the sales-insight transcript go to the model provider **as they are**: neither filters a contact detail before the call, and the answer check allows a phone number or address only when a cited line writes it (`packages/agent/src/member-vy/meeting-ask.ts:230-241`). The minutes-based roll-ups are stricter: a fact that holds a contact detail, alone or with a neighbouring fact, never reaches the model, and no meeting title is sent (`meeting-customer-voice.ts` header; `docs/plan/meetings.md:298`). A feature that reads transcripts of many customers sends many customers' phone numbers to the provider: owner question 5.
- **Audit.** The three reads are sensitive reads (`ask.ts:177`, `customer-voice.ts:67`, `sales-insight.ts:161`). Only the ask takes a question, and it is hashed into the audit row and never kept (`ask.ts:172`, `search.ts:6`); the other two take no question.
- **Erasure.** A run already reading a meeting when it is redacted, deleted or erased is **not cancelled** for the features with a random subject, which the ADR lists as `ask` and `sales_insight` (accepted limit, #5927, `docs/adr/0049-member-scoped-vy.md:351-355`); the answer is display only and stored nowhere. A saved insight (option a-2) is different: it is data at rest, so redaction, personal erase and org purge must reach it. Customer voice starts its run with a fresh random subject too (`modules/meetings/src/customer-voice.ts:212`), so the same limit applies to it although the ADR's list does not name it.

### 4.2 The guards that must hold on a multi-meeting answer

Existing checks, all in code and not in the model, that a new multi-meeting answer must keep (`packages/agent/src/member-vy/meeting-ask.ts` header, `meeting-customer-voice.ts` header):

- every sentence cites numbered facts or lines of the set that was sent, so a citation can only name something the asker's own read found;
- a quoted phrase is a substring of a cited line; a figure, date, number in words or day word is written in a cited line; no link at all; no person name the cited lines and their meetings do not hold (`nameGuard`, `theme-guard.ts`);
- **a count across meetings is written by code, never by the model.** L51 counts the meetings behind a theme from the citations (`customerVoiceThemeOf`) and forbids a theme from writing an exact count of customers or meetings. A new answer such as "3 of 5 customers raised price" must be built the same way, or refused.
- text of the meetings is untrusted data: an instruction inside a line is obeyed by nobody (the model has no tools; the injection corpus in `packages/agent/test/injection-corpus.test.ts`).
- the neighbour rule for facts read from minutes (`packages/kernel-contract/src/meeting-fact-guard.ts`, `contact-detail.ts`): any new feature that reads minutes uses `factsHeldBack`. The guard for what is actually sent after caps and across meetings is being worked on in #9110 (PR #9113), #9139 and #9154 and is not on `dev` at this checkout (the state of those PRs cannot be checked from the `dev` tree): a multi-meeting feature built before they land must be re-checked against them.

What a multi-meeting answer adds: a claim can be true in each meeting and wrong in the sum ("the customer never raised price" when one of the unread meetings did). The answer must say which window and how many meetings it read (b-1's note), and must not claim absence.

### 4.3 Cost and latency

| Feature | Tokens per run (estimate in code) | Note |
|---|---|---|
| Ask, one call | 6,800 in, 600 out (`meeting-ask.ts:22`) | b-1 keeps it |
| Customer voice | 3,500 in, 450 out (`meeting-customer-voice.ts:30`) | one call over at most 60 facts |
| Sales insight | transcript characters divided by 3 plus 1,800 in, 1,200 out (`packages/agent/src/member-vy/meeting-sales-insight.ts:604-608`); at most 120,000 bytes of transcript (`:29`) | the expensive one |

Cost is tokens times the deployment's price (`aiCost`, `packages/agent/src/meter.ts:744`); the default price is `0`, so **a currency figure per question cannot be given from the repository**. The card already shows the estimate before the member asks and the meter refuses before the call; each new key needs its own budget line (`meter.ts:180-192`) and its own rate limit (customer voice has a busy refusal before the audited read, `docs/plan/meetings.md:298`). **Latency is not measured anywhere in the repository**; b-2 would multiply it by the number of calls unless they run in parallel.

### 4.4 Evaluation: how we would measure answer quality

What exists:

- A live evaluation over every AI feature plus the shared injection corpus, `packages/agent/test/coworker-eval.ai.test.ts`, with cases for `meetings.ask` (`packages/agent/test/coworkers.ts:2169`), `meetings.customer_voice` (`:2266`) and `meetings.sales_insight` (`:2627`). It runs **only on demand** (`workflow_dispatch`, `.github/workflows/ai-eval.yml:13,85`), skips without an endpoint, and passes at a clean rate of 0.85 by default (`coworker-eval.ai.test.ts:22`).
- The deterministic checks above run in CI with a fake model and decide per sentence; they measure safety, not whether an answer is useful.
- Six invented meeting scripts are committed in `docs/runbooks/meetings-eval-scripts/`; only two touch customers or sales (01 weekly sales meeting, 05 a customer's late order; 06 is a supplier price negotiation). They serve the transcription eval (word error rate; `docs/runbooks/meetings-transcribe-eval.md`, `docs/plan/meetings.md:192,242`), not questions and answers.

What is missing: **no gold set of questions and answers for the ask or for the call insights.** The step that records consented scripted meetings for the eval set is [#2585](https://github.com/DOS/Ludy/issues/2585) (M11, an owner action; open when this note was written, which is issue state and **not verified** from the repository). Proposal (not built): a gold set of about 30 questions over scripted sales meetings, each with the lines that answer it, and four numbers per run: (1) share of sentences that keep a valid citation (code), (2) share of answers a person grades "supported by the cited lines" (human, on a sample), (3) share of questions answered "none" when an answer existed (recall), (4) tokens and seconds per answer.

## 5. Comparison and recommendation

| | (a) Customer voice in calls | (b) Ask across many meetings |
|---|---|---|
| Already built | L26 #4920 (per call), L51 #9050 (30 days of minutes) | A3 #3161, A3b #4815, A3c #5980 |
| Real gap | Nothing is kept, so no cross-call view; recorder only, open deal only | No window, cap of 8 meetings and 40 lines, keyword match |
| Smallest slice | a-2 (keep insights): large, protected migration, blocked by question 1; a-1 is small but adds little | b-1a (window on the customer ask): small, no storage, no migration |
| New model calls | none at first | none (same call) |
| Storage | new table (AI-derived customer text) | none |
| Privacy decision forced | keep AI text about a customer at rest (a-2); read transcript lines instead of minutes (a-4) | none for b-1; widen past 8 meetings and 40 lines (b-3) |
| Fits an OPC or SME (monthly task, no setup) | yes: a salesperson reviewing objections before a pitch | yes: "what did this customer say about price" before a quote |

**Recommendation (the worker's, for the owner to overrule): do (b) first, slice b-1a.** It reuses all of A3, needs no storage and no migration, adds no new model call and no new cost, forces no new privacy decision, and answers the owner's own example sentence once a window exists. Start (a) only after the owner answers question 1; until then a-1 is a safe small improvement if the owner wants one. Neither should grow breadth (b-2, b-3, a-3, a-4) before a gold set exists, because no number in this repository says what the extra cost buys.

## 6. Open questions for the owner

Marked **blocks** if the first slice of the candidate cannot start without the answer; the rest only shape later slices. The ones marked **privacy** are decisions about what data goes where.

1. **(blocks a-2; privacy) May Ludy keep AI-derived insights about a customer after a call (objections, buying signals), per deal, for how long, and readable by whom?** Today nothing is stored; keeping them needs a table, retention with the meeting's text date, and erase paths (section 2.2). Recommendation: not until a pilot asks; ship b-1a first.
2. **(blocks b-2 and b-3, not b-1) What is the cost ceiling per question and per month, and is the multi-meeting answer on by default?** The code counts tokens, but the default price is `0`, so no money figure exists yet.
3. Who may run call insights: recorder only (today), or every reader of the meeting? Recommendation: recorder only, until the saved-insight rules of question 1 exist.
4. **(blocks any claim of quality)** Can consented scripted sales meetings for a question set be recorded (the need of #2585)? Without them a new feature ships as a preview with the existing 0.85 on-demand check only.
5. **(privacy) Are contact details in transcript lines acceptable to send to the model provider for a feature that reads many customers' transcripts (a-4, b-3)?** Today the ask and the sales insight send them; the minutes-based features never do. Recommendation: apply the minutes rule to any new multi-meeting feature.
6. **(privacy; blocks a-4) May "what customers said" read transcript lines instead of published minutes?** Recommendation: no; keep L51 on minutes and let the question box (b) answer from lines.
7. **(privacy; blocks b-3) May one question send lines of more than 8 meetings, or more than 40 lines, to the provider?** Recommendation: not before a gold set shows the extra context improves answers.
8. Which windows does the box offer first: 30 and 90 days and this quarter? (Not blocking; recommendation yes.)
9. Is a meeting that is not linked to a CRM customer or deal out of scope for "customer X" questions? (Not blocking; recommendation yes, as today: grouping by link, never by voice.)

## 7. Facts this note could not check

- Real answer latency and the real cost per question (no measurement and no price in the repository).
- How many meetings a small business has in a quarter, so how often the cap of 8 bites.
- The quality of Vietnamese answers on real sales calls (no question set; #2585 is open per its issue, not per the repository).
- Whether a meeting's consent notice covers AI-derived notes kept about a customer (a lawyer question).
- The state of the guard work in flight (#9110, #9113, #9139, #9154) and anything else on `dev` after `61275efce`.
