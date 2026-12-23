# Ludy CRM, slice 1: deals, one pipeline board, saved views, contact import

> Plan for the first slice of the CRM module (`crm`, product name "Ludy CRM"), 2026-11-01. Owner decision of 2026-11-01 ([#2223](https://github.com/DOS/Ludy/issues/2223), kernel plan Decision 21): open the first CRM slice now, as an exception to Decision 2 for this slice only, like Decision 20 did for Calendar. It follows the shape of [calendar.md](calendar.md). The recommendation it carries out is decision 1 of the [CRM reference study](../research/crm-reference-study.md) (#2122); the study's decisions 2 to 4 (AI agents, capture from email and calendar, Vietnamese channels) are **not** part of this slice and wait for the owner, except the three ideas the owner took from Clay on 2026-11-25 (tax-code fill, pre-meeting research, signals), which are in section 10. Focus per the owner's decision of 2026-10-31: one-person companies and SMEs first, no enterprise features. Vietnamese summary for the owner: [crm.vi.md](crm.vi.md).

## 1. Goal

Give a one-person company or a small team a place to see who it might sell to, how much, and how far along each sale is, next to the books it already keeps in Ludy.

After this slice a member can:
- keep **deals** (cơ hội bán hàng) on the contacts and companies Ludy already holds as `party`, each with an amount and an expected close date;
- see every open deal on **one pipeline board**, move a card from stage to stage by dragging it (or from a menu, on a phone), and close it as won or lost;
- **save a view** of the deals or the contacts (a filter and a sort), private or shared with the org;
- **import contacts and companies** from a CSV or Excel file, with a duplicate check on tax code, email and phone and a preview before anything is written.

The pilot deployment runs finance only, so nothing here is customer-visible yet. Build for quality, not speed: each step is one end-to-end PR (migration, command, contract, UI, tests).

## 2. Scope and non-goals

**In slice 1:**
- Deals on `party`: title, amount (a decimal string, NUMERIC in SQL, VND), expected close date, owner (a member), stage, order inside the stage, a reason when lost.
- One pipeline per org: ordered stages, editable by owners and admins, with the terminal stages Won and Lost. Moving a card is a command.
- Saved views for deals and for contacts: simple AND filters and one sort, private or shared.
- A contacts screen (list, search without Vietnamese marks, create) so views and import have somewhere to live.
- Import of contacts and companies: upload, map columns, preview with duplicates, commit as one audited command.
- Deal events on the party's timeline (`activity`).

**Not in slice 1 (they wait for the owner):**

| Out | Why |
|---|---|
| AI of any kind (summaries, next steps, drafts, capture, enrichment) | Study decisions 2 and 3; every AI write is a proposal and needs bulk approval first |
| Email, calendar or Zalo capture onto the timeline | Study decisions 3 and 4; needs the Service inbox and capture rules |
| Custom fields and custom objects | Each field needs a data class before agents may write it; one-person companies rarely need them first |
| A second pipeline, weighted forecast, probability per stage | A one-person company starts with one pipeline (study section 7) |
| Automations, workflow builder, agent templates for deals | The kernel process engine is the place, later |
| Products or line items on a deal, quotes, invoices from a deal | Accounting line decides the hand-off; a deal links to an invoice later |
| Deal contacts beyond one party | `record_link` is a Phase 3 kernel item; decide with real demand. (The person to company link is built, section 4.6, without it.) |
| Record sharing, teams, territories | A one-person company has no sharing need |
| `/v1`, `/mcp`, outbound webhooks, import from another CRM | Not built; file import is enough |
| Native mobile app | The web app is phone-friendly (section 5); a native app waits |

## 3. Fit with what exists

| Need | Reuse | New |
|---|---|---|
| Who the deal is with | `crove_kernel.party` (`organization` or `person`, tax code unique per org, email, phone), its duplicate hints and "mark duplicate" (`packages/kernel/src/parties.ts`) | a `kernel.party.create` command (there is none: parties come from extraction and bookings today) |
| The crm module | `modules/crm` (manifest, event types, bookings), `MODULE_SCREENS.crm`, entitlement `crm` (Decision 10), `CROVE_MODULES` (ADR-0031) | tables, commands and screens for deals, stages and import |
| Timeline | `crove_kernel.activity`, written with `ctx.activity()`; a booking already writes one on its party (Calendar C5) | kinds `deal.created`, `deal.stage_changed`, `deal.won`, `deal.lost`, `party.imported` |
| Saved views | `crove_social.saved_view` (#1300): named filters, private or shared, per-member cap, restrictive RLS | a kernel `saved_view` and a small Filter AST, as the kernel plan lists (Phase 3 "Kernel additions"); Social is not moved in this slice |
| Order of cards | `modules/notes/src/sort-key.ts`: fractional keys, a move rewrites one row | moved to `@crove/kernel-contract` so both modules share it (section 6, CRM-5) |
| Money | NUMERIC in SQL, decimal strings on the wire, `@crove/l10n-vn` money helpers, `apps/app/src/components/amount-input.tsx` | none |
| File intake | `kernel.file` upload (`beginUpload`, `claimUpload`), the preview then import pattern of `finance.bank.preview` and `finance.bank.import` (`modules/finance/src/bank.ts`) | a staging table and the contact mapping |
| Excel | `exceljs` (patched, already used by Finance's exports) | reading `.xlsx` in the crm module (step K6) |
| Search without marks | `crove_kernel.search_fold` (Finance's search, #673), `pg_trgm` | a contact search query using it |
| Drag and drop | the native HTML5 drag events of `apps/app/src/components/social-board.tsx` | the deal board (no new dependency) |
| Org purge, export, personal data | `crove_kernel.org_purge` (#1024), the personal data registry (#923), data classes (#1599) | each new table added to the purge in its own migration; registry entries for the new `pii` columns |
| Notes on a party | `modules/notes` panel (`apps/app/src/components/notes-panel.tsx`) | shown in the contact panel; no change to notes |

## 4. Data model

All tables are tenant tables: `org_id`, `PRIMARY KEY (org_id, id)`, RLS through `crove_kernel.apply_tenant_rls`, foreign keys led by `org_id` and backed by an index, `timestamptz` only, money `numeric`. The crm module reaches only `crove_kernel` (the module schema rule, `tools/test/module-schemas.test.ts`). The G3 tenant conventions are checked by `packages/db/test/invariant/conformance.db.test.ts`: primary key `(org_id, id)`; foreign keys led by `org_id` and backed by an index; no `timestamp without time zone`; money columns `numeric`; no foreign key between module schemas except to `crove_kernel`. Every migration adds its tables to `crove_kernel.org_purge`: it copies the function forward from its newest definition on `main` (not from the CRM one of `20261030130100_crove_kernel_org_purge_crm.sql`, which is older) and adds the new tables in foreign-key order, children before parents. It also updates the module manifest with the class of every column, and regenerates `pnpm db:types`. A CHECK-constraint set is a const array in `packages/db/src/schema.ts` and is listed in `check-unions.db.test.ts`.

### 4.1 `crove_crm.pipeline_stage` (one pipeline per org)

| Column | Notes |
|---|---|
| `name` | 1 to 40 characters, one line |
| `kind` | `open`, `won`, `lost` |
| `position` | integer order, 1 upward, kept gapless by the commands under the pipeline lock; `UNIQUE (org_id, position) DEFERRABLE INITIALLY DEFERRED` so a reorder swaps positions in one transaction and a duplicate fails. The CHECK is `position >= 1` only (changed in K1): the 12-stage cap is the commands', so a cap that changes is not a migration |
| `created_at`, `updated_at` | |

Rules: at most 12 stages; exactly one `won` and one `lost` stage per org (`UNIQUE (org_id, kind) WHERE kind IN ('won','lost')`), always the last two positions; open stages can be renamed, reordered, added and removed (removal only when no deal is in the stage). A fresh org has no rows; `crm.pipeline.setup` creates the defaults on first use: "Mới", "Đã liên hệ", "Báo giá", "Thương lượng" (open), "Thắng" (won), "Thua" (lost). There is no `pipeline` table (CRM-2): a second pipeline later adds one with a backfill.

### 4.2 `crove_crm.deal`

| Column | Notes |
|---|---|
| `party_id` | the contact or company; composite FK `(org_id, party_id)` to `crove_kernel.party`, `ON DELETE RESTRICT` |
| `title` | 1 to 200 characters, one line; class `pii` (a title often carries a name) |
| `amount` | `numeric(20,2) NOT NULL DEFAULT 0 CHECK (amount >= 0)`, a decimal string everywhere else |
| `currency` | `CHECK (currency = 'VND')` for now; widening the check is a later migration (CRM-4) |
| `stage_id` | composite FK to `pipeline_stage`, `ON DELETE RESTRICT` |
| `sort_key` | `text COLLATE "C"`, the fractional order inside the stage (`sort-key.ts`) |
| `expected_close` | `date`, nullable |
| `owner_user_id` | the member in charge; composite FK to `crove_kernel.tenant_member` with `ON DELETE SET NULL (owner_user_id)`, so a removed member leaves the deal unowned |
| `lost_reason` | text up to 200 characters, only on a deal in a `lost` stage; class `pii` |
| `closed_at` | set when the stage kind is `won` or `lost`, cleared when a deal moves back to an open stage |
| `version` | optimistic concurrency, as `party.version`: an edit sends the version it read |
| `created_by`, `created_at`, `updated_by`, `updated_at` | |
| `ai_grant_id` | `uuid`, nullable (#6624): the connected AI app's grant that opened the deal over MCP, set by the trigger `mcp_deal_grant` from the sealed context only and never writable by a tenant role; it is what lets that same grant edit the title, amount and expected close later (`crm.mcp.deal_update`), and no other grant, person or closed deal |
| `referred_by_party_id` | `uuid`, nullable (#8184): optional contact or company that referred this deal; composite FK `(org_id, referred_by_party_id)` to `ludy_kernel.party` with `ON DELETE SET NULL (referred_by_party_id)`, plus `CHECK (referred_by_party_id IS NULL OR referred_by_party_id <> party_id)` (self-referral is also refused across duplicate merges) |
| `referred_by_origin` | `text NOT NULL DEFAULT 'ui' CHECK (referred_by_origin IN ('ui', 'mcp'))` (#8184): trigger-only stamp written by `mcp_deal_grant` (no `UPDATE` grant to `ludy_tenant`) so the deal screen and MCP responses mark a referrer filled by Dy |
| `referral_won_at` | `timestamptz`, nullable (#8184): stamped once when a deal with a referrer first moves into a `won` stage; enforced immutable by `mcp_deal_grant` (`REFERRAL_WON_IMMUTABLE`) so moving back and forth never raises a second timeline entry, Home line, or `engage.referral_won` wake |

Indexes: `(org_id, stage_id, sort_key)` for the board, `(org_id, party_id)` for a contact's panel, `(org_id, owner_user_id)`, `(org_id, expected_close) WHERE closed_at IS NULL`, `(org_id, referred_by_party_id) WHERE referred_by_party_id IS NOT NULL`, and `(org_id, referral_won_at DESC, id) WHERE referral_won_at IS NOT NULL AND referred_by_party_id IS NOT NULL`. A deal's status (open, won, lost) is its stage's kind, never stored twice. Deals are not scoped to a legal entity (CRM-6): a deal is a sales intention, and the legal entity appears with the invoice.

### 4.3 `crove_kernel.saved_view`

A kernel table, because contacts and deals (and later Social, tickets, documents) share one model. Columns: `user_id` (the owner), `scope` (`crm.deal`, `crm.party`; a text matching `^[a-z]+\.[a-z_]+$`, checked by the command against the scope registry in `@crove/kernel-contract`), `name` (1 to 60), `filters` (jsonb object, at most 4 KB), `sort` (jsonb, nullable), `shared`, timestamps. Unique `(org_id, user_id, scope, name)`; at most 30 per member per scope, counted under a lock. The RLS and grants copy `crove_social.saved_view`: a member reads their own views and the org's shared ones; changes their own; an owner or admin may change or delete a shared one; a view goes with the membership (the foreign key cascades); the worker's system context reads and deletes them (purge); an agent context reads none.

**Filter AST**, version 1: `{ "v": 1, "all": [ { "field": "...", "op": "...", "value": ... } ] }`, at most 8 conditions, all ANDed. The registry says, per scope, which fields exist, their type, and which operators each accepts. A view stores only the AST; the server turns it into a Kysely `where`, so a view only ever narrows what RLS already lets the member read. Unknown field or operator: 422. A condition naming a stage or member that no longer exists matches nothing and is shown as "đã xóa" so the person can fix it.

| Scope | Fields (operators) |
|---|---|
| `crm.deal` | `search` on the title (contains, without marks), `stage` (in), `status` (open, won, lost), `owner` (is, is me, is empty), `party` (is), `amount` (at least, at most), `expected_close` (before, after, overdue, within next N days, is empty), `created` (within last N days) |
| `crm.party` | `search` on name, email, phone, tax code (contains, without marks), `kind` (is), `has_email`, `has_phone`, `has_tax_code` (yes or no), `has_open_deal` (yes or no), `created` (within last N days) |

Sort: one of a scope's sortable fields (`created`, `name`, `amount`, `expected_close`, `updated`), ascending or descending, with the id as the tie-breaker so paging is stable. Nested AND/OR groups wait (study section 7: "Later").

### 4.4 Import staging: `crove_crm.import_batch` and `crove_crm.import_row`

`import_batch`: `filename`, `status` (`staged`, `committed`, `cancelled`, `expired`), `on_duplicate` (`skip` or `fill_empty`, set at commit), counts (`total_rows`, `new_rows`, `duplicate_rows`, `conflict_rows`, `invalid_rows`, `created_rows`, `updated_rows`), `created_by`, `created_at`, `decided_at`. The CSV is read in the browser, as the bank statement import does: the file is never stored, so there is no `file_id`, no claim and no parsing sandbox, and no file with personal data to keep or purge.

`import_row`: `batch_id`, `row_no`, the normalized fields (`kind`, `name`, `tax_code`, `email`, `phone`, `address`; classes `pii`, `contact`, `national_id_if_individual` as on `party`), `outcome` (`new`, `duplicate`, `conflict`, `invalid`), `reason` (a fixed code such as `DUPLICATE_TAX_CODE`, never a value), `match_party_id`.

Retention (CRM-9): rows live only while a batch is `staged`. Commit and cancel delete them in the same transaction. A batch staged for more than 7 days is refused (a commit answers `expired`) and its rows are deleted the next time any import command runs in that org (K5, lazy expiry); a scheduled worker sweep deletes them across orgs, so an org that never imports again keeps nothing (K5b). Only the counts stay. Rows carry personal data, so the batch tables join the personal data registry and the org purge.

### 4.4a Stale deals: `crove_crm.deal_next_step` and `crove_crm.deal_setting` (#2381, as built)

An open deal that nobody changed for N days, or whose expected close has passed, raises one next step for the member in charge. The rule is deterministic: no model, no text, no network, so it runs unattended (AI-first map 5.3, "take now"; Dy's follow-up draft on a step is a separate read the person asks for, section 4.4b).

- **`deal_next_step`**: `deal_id`, `reason` (`no_activity` or `past_close`), `assignee_user_id` (the deal's owner when raised; none for an unowned deal, which owners and admins read as theirs, and once that member is removed), `since_on` (the day the deal went quiet, or its expected close), `raised_at`, `status` (`open`, `done`, `closed`), `snoozed_until`, `resolved_at`, `resolved_by`, `closed_reason` (`deal_edited`, `deal_moved`, `deal_closed`). It holds a code and dates and no text, so it carries no personal data (the deal's title stays in the deal). At most one is open per deal (a partial unique index). Read through the deal's own rule; only the system context inserts one (a row policy), a member with a write role marks it done or snoozes it, and a guard trigger holds each actor to its transitions: a resolved step is final, a snooze is a time, a done carries the member's own name. Deleted only with its deal or by the org purge.
- **`deal_setting`**: one row per org, `stale_days` 7 to 60 (14 until set), written by owners and admins only.
- **The rule** (`crm.next_step.raise`, a system command run once a day per org by the CRM worker at 04:00 Vietnam time, after the import sweep; the worker-only definer `crove_crm.deal_stale_orgs` lists the orgs): an open deal is stale when its `updated_at` is N days old (every deal command sets it, and a deal has no activity of its own), or its `expected_close` is before today in Vietnam's calendar. `past_close` wins when both hold and is raised even if the deal was edited yesterday. A deal gets a step only when it has none open and none resolved in the last N days; that is what keeps "done" (which does not touch the deal) from raising the same step again the next morning, and an edit that leaves the deal overdue from raising `past_close` again that night. At most 500 new steps per org per run, the longest quiet first; running it again raises nothing. It also closes open steps of deals that left the open stages (a safety net).
- **Closing by itself**: `crm.deal.update`, `crm.deal.move` (to any stage) close the deal's open step in their own transaction, and the foreign key removes it with a deleted deal.
- **People**: `crm.next_step.done {nextStepIds}` and `crm.next_step.snooze {nextStepIds, days: 3 | 7 | 14}` for owners, admins and members, 1 to 20 ids; one click and a bulk are the same command, and the audit row holds the ids and counts, never a title. A step already resolved, or gone with its deal, is skipped and answered as such. `crm.deal_setting.set` for owners and admins; `crm.next_step.list` and `crm.deal_setting.get` for every role. The Deal carries `followUp` (the open, unsnoozed step) for the badge.
- **Screen**: the "Cần theo dõi" badge on the card and in the list; the "Việc tiếp theo" tab of the deals screen (mine by default, everyone's one click away), done and snooze per row and for picked rows; the days in the deals settings.
- **Home** (#2383): the R0 read `crm.today` answers `TodayItem[]` (`@crove/kernel-contract`, app `crm`) with the member's own open next steps (a flag, or a deadline when past close), their own open deals closing today and their own bookings today that have not ended; at most 20 of each kind, the rest of the next steps as one grouped item with a count. No item carries text a person typed: the title is a message key with numbers (`crm.noActivity` and `crm.pastClose` with `days`, `crm.nextStepsMore` with the count, `crm.dealClosesToday`, `crm.booking` with `time` as `HH:mm` in Vietnam time); `href` is the org-relative screen (`/deals?tab=next`, `/deals`, `/bookings`), which Home prefixes with the org.

### 4.4b Dy's follow-up draft for a step: `crm.followup.source` and `crm.next_step.draft` (#3101, as built)

A person asks "Soạn tin nhắc" on a "Cần theo dõi" step (the deals screen, or the customer's conversation panel) and gets a message to read, edit and send. Nothing runs by itself and nothing is stored or sent by the job: a person presses Send in the reply box ("Chèn vào ô trả lời") or in their own mail program ("Mở thư email", a `mailto:` draft).

- **Facts by code** (`crm.followup.source`, a read for owners, admins and members, no audit row): the step's reason, the contact's name and email, the days (quiet; since the expected close; since the quote was sent; for an expiring quote the days left) and the deal's current `sent` quote with its number, its total as a decimal string and its validity. No customer message, tax code, address or phone is read. A step that is done or closed answers `NEXT_STEP_NOT_OPEN`; a quote step whose quote nobody waits for any more answers `QUOTE_NOT_WAITING`. A quiet deal with a sent quote carries that quote's number, total and link; a deal with none says only the days, never the deal's own amount (an internal estimate, not a figure for the customer).
- **The link** is made by the member's own `crm.quote.create_link` when the draft is asked for (audited in their name, the token in the answer only, the usual limit of live links per quote); a server that does not know its public address gives a draft with no link and says so.
- **The words** are Dy's alone (`packages/agent/src/crm-followup.ts`, metered as `crm.followup_draft`): a lead-in and a closing, written without being told any fact, not the contact's name, a quote, an amount, a date or a number of days. They are refused when they hold a figure, a number in words, a currency, a link, an address, the contact's name or the org's name, or are empty or too long. The whole text is composed by code (greeting, the words, the fact lines, the closing) and checked again against the facts: it must equal that composition, hold no figure or link the facts do not hold, and hold the exact total and the link when there is a quote.
- **AI off, spent, busy or failing**, or words refused: the fixed Vietnamese words stand with the same facts, and the answer names the state (`used`, `off`, `busy`, `budget`, `failed`). The core works with AI off.
- `crm.next_step.list` takes an optional `partyId` so the conversation's panel lists only that contact's steps.

### 4.5 Phone key

Matching on phone needs one form for `0912...`, `+84 912...` and `84912...`. A pure function `phoneKey()` in `@crove/kernel-contract` (strip spaces and punctuation, turn a leading `+84` or `84` into `0`) has an immutable SQL twin `crove_kernel.phone_key(text)` and an expression index `party (org_id, crove_kernel.phone_key(phone))`; a test runs both on one table of cases. Stored `party.phone` is not rewritten.

### 4.6 The company of a person (#2438, CRM-Q5, as built)

A person works at one company: `crove_kernel.party.company_id`, a nullable column of the person that points at a company of the same org (`20261122010000_crove_kernel_party_company_link.sql`). It is a column, not a `record_link` row, because `record_link` is an unbuilt Phase 3 table (a factory test, an `org_purge` carry, a polymorphic row the database cannot check) and `party` already has the convention: `duplicate_of` (#887) is a self-reference led by `org_id`, a CHECK against itself, a partial index and a guard trigger. `company_id` follows it: the foreign key `(org_id, company_id)` names a party of this org only; `party_company_not_self` and `party_company_person` (only a person has a company) are CHECKs; `party_company_guard` refuses a company that is not an organization or is merged into another (`PARTY_COMPANY_INVALID`); `party_company_kind_guard` keeps an organization people point at from becoming a person. No table is added, so no row-level policy or factory; the foreign key is `ON DELETE SET NULL (company_id)`, so the org purge (which keeps the parties a voucher names and deletes the rest) never trips on a kept person whose company goes. A company merged into another later (`kernel.party.mark_duplicate`) keeps its people pointing at it and every read shows them under the company kept; nothing is re-pointed. An erased party (`kernel.personal_data.erase`, a party with no document) loses its own link with its name, and the people who worked at an erased company lose theirs. Only a member who sees every legal entity changes a party's kind (the check reads the books as the member, and `party` is not scoped by entity yet, #1538), and a company people work at is merged only into another company.

`kernel.party.set_company` (R1, internal; owners, admins and members; no agent) takes `{ partyId, companyId | null, version }`: set, change or clear in one action, from the person's page or the company's. It locks the person and the company in id order and refuses, each with its own typed error, an unknown party or one of another org (`PARTY_NOT_FOUND`), a party that is not a person (`PARTY_NOT_PERSON`), a company that is a person (`PARTY_COMPANY_NOT_ORGANIZATION`), a merged company (`PARTY_IS_DUPLICATE`, naming the one kept), itself, and a stale `version` (`PARTY_CHANGED`). The person's `version` rises, the audit row holds the ids only (the party, the new company, the previous one) and the timelines of the person and of both companies get a fixed sentence that names no one. The same link again changes nothing.

`crm.contact.list` adds, to each contact, `company` (the company of a person, read through a merge), `peopleCount` (the people who work at a company, the ones linked to a company merged into it included) and `openDeals`; the `crm.party` filter scope has a `company` field (a company, or none). The screens are two: **Người liên hệ** (`/contacts`, the kind `person`: name, company, phone, email) and **Công ty** (`/companies`, the kind `organization`: name, tax code, people, open deals), the same component with the kind fixed by the screen, so a saved view keeps its filters and never the kind. A row's panel shows the link and changes it (a picker over the same list, by kind): a person's panel the company, a company's panel its people, each removable, with a picker to add one. A party made by an invoice is a company by default (the kernel's default kind), so the edit form of a contact may change the kind (`kernel.party.update` takes an optional `kind`): only while nothing points at the party (no invoice, voucher, ledger line, vendor rule, deal, booking, contact thread, person who works at it or party merged into it, `PARTY_KIND_LOCKED`), and a person clears their company first (`PARTY_HAS_COMPANY`); the form says so in one line and no data is rewritten. Kế toán is untouched: its customer and vendor reads select their own columns and its key stays the tax code (`apps/kernel/test/party-company-accounting.db.test.ts` runs the reads and the match of an invoice's party by tax code with `company_id` set and with none, and shows a company the writer cannot see refused, as the legal-entity policy to come on `party`, #1538, will hide one). **The import's Công ty column** (#2438 PR 2, as built, migration `20261122020000_crove_crm_import_company.sql`): a person's row may name the company they work at, as a name or as the company's tax code. `crm.import.stage` resolves the cell against the org's companies (a tax code of ten digits, with or without a branch suffix, else the name folded as the search folds it, `crove_kernel.search_fold`) and keeps on the staged row what it came to (`company_state`: `matched` to an existing company, the one kept when it was merged; `new`, a name the org does not have; `in_file`, a company that is a new row of the same file, which the commit makes first and links to, wherever its row stands, so no second one is made; `unknown_tax_code`, a tax code no company has, and any cell of nine digits or more that is no tax code, never a name; `ambiguous`, two companies of that name, so none is guessed; `none`, no cell, a row of a company, a placeholder such as N/A or Tự do, or a cell a party cannot store, which is staged and shown but never looked up); a company merged into another answers as the one kept by name as by tax code, unless the kept party is no company, with the company matched and the cell as read (personal data like the rest of the row, deleted with it). The preview shows it per row and counts the companies a commit could make (`newCompanies`, one for each name the new rows share). `crm.import.commit` reads the cells again, locks the companies it links to, and links each new person to the existing company; a company the org does not have is made, as a party of the kind company with the lowest trust, **only when the person ticked the box** in the preview (`createCompanies`, off by default) and never for a duplicate row; a duplicate row's company is filled, when `fill_empty` was chosen, only into a person who has none and only from an existing company. Without the box those people are imported with no company. A company's row has no company, and the audit row holds counts and the choice, never a name. The file's header "Công ty" is the Company of a file that also has a column naming its people (Họ tên, Tên, Name), and the Name of a file that is only a list of companies, as before. **The company suggestion of the sales coworker** (#2438 PR 3, as built, no migration): the panel of a person with no company offers up to five companies, read on open and never stored (`crm.contact.company_candidates`, then `suggestCompanies` in `apps/kernel/src/contact-company-ai.ts`). Three rules, deterministic and read as the member, in this order, each company once under the first that finds it: **(1)** a company tax code the person wrote in their own messages (the newest forty of their linked conversations, inbound only; a private message is read by owners and admins only, the database's rule, so a plain member gets nothing from one), with a branch suffix matching its enterprise; **(2)** a company that writes from the person's email domain (a free mail address, such as gmail.com, says nothing); **(3)** a company whose name has, as a whole word, the word at the heart of that domain ("acme" of an address on `mail.acme.com.vn`; two-label suffixes such as `com.vn` are skipped). Only the third group is ordered by the model, through the AI meter (feature `crm.company_rank`, the `crm` budget line, a budget of its own of twelve calls a member a minute), and only when it has two or more names: the model sees the person's name, the word and the company names, fenced as untrusted data, and adds none. With the model off, spent, busy or failing, or the org's switch for AI on its customers' words off (the names of its contacts reach the model), the names keep their own order, the answer says why in `ai` and the panel shows the same candidates with no error. The person clicks to link (`kernel.party.set_company`); the copy names the coworker through the roster placeholder.

## 5. Commands, queries and risk

Every state change is a command through `Runtime.execute()`; each declares risk and side effect, and `apps/kernel/test/side-effects.test.ts` fails on one that does not. All are R1, `sideEffect: 'internal'`: they change only the org's own records, send nothing and post nothing to the ledger. No command is R2 or R3, and none is a proposal. **Agents write none of them**: the agent write allowlist (ADR-0029) is unchanged, and every deal, stage, view and import command refuses a non-user actor. Viewers read only.

| Command | Access | What it does |
|---|---|---|
| `crm.pipeline.setup` | owner, admin, member | Creates the default stages when the org has none; idempotent |
| `crm.stage.add`, `rename`, `reorder`, `remove` | owner, admin | Edits the open stages within the rules of 4.1 |
| `crm.deal.create` | owner, admin, member | Creates a deal in the first open stage (or a chosen one), writes `deal.created` on the party's timeline |
| `crm.deal.update` | owner, admin, member | Title, amount, expected close, owner, party; refused with `STALE_VERSION` when someone saved in between |
| `crm.deal.move` | owner, admin, member | Moves to a stage and a place (`before` or `after` a deal, or the end), sets or clears `closed_at`, takes a `lostReason` for Lost; writes `deal.stage_changed`, `deal.won` or `deal.lost` |
| `crm.deal.delete` | owner, admin, or the deal's creator | Hard delete; the audit row keeps the field names and class markers, never the title or amount (`auditValue`, #1626) |
| `kernel.party.create` | owner, admin, member | A person or company by hand: name, tax code, email, phone, address, validated as `kernel.party.update` is; a tax code already used refuses with the existing party named |
| `kernel.saved_view.save`, `rename`, `set_shared`, `delete` | any member for their own; owner or admin for a shared one | Per section 4.3 |
| `crm.import.stage` | owner, admin, member | Takes the rows the browser read and mapped (at most 2,000), checks each one as `kernel.party.update` does, classifies it, writes `import_row`s; writes no party |
| `crm.import.commit` | owner, admin, member | Re-checks each staged row against the party table now, creates the new parties, optionally fills the empty fields of duplicates, deletes the rows, writes one audit row with the counts and a `party.imported` activity per created party; answers the counts and the rows it skipped, with their reason codes; idempotent on a committed batch, and `expired` on one past 7 days |
| `crm.import.cancel` | the batch's creator, owner, admin | Deletes the staged rows |

Queries (R0, read only; RLS decides what a member sees): `crm.party.search` (a few parties by name or tax code, for the deal form's picker, until K4's contact list), `crm.stage.list`, `crm.deal.board` (open stages with their cards, count and amount sum per stage, plus the closed deals of the last 30 days), `crm.deal.list` (cursor paging, view or ad-hoc filter), `crm.deal.get`, `crm.party.deals`, `crm.contact.list`, `kernel.saved_view.list`, `crm.import.preview` (the staged rows with outcomes, a page at a time).

**Derived facts.** Activity summaries are fixed text plus the stage name, never a deal title, amount or contact value (activity's rule). From K2 the commands emit invalidation hints (`crm.deal`, `crm.party`) carrying only the id, so the board refreshes through the stream (#69); K1's list refreshes after the member's own changes. Shipped in [#3293](https://github.com/DOS/Ludy/issues/3293) as the stream types `crm_deal` and `crm_party` (the channel payload carries no dot): a trigger on `crove_crm.deal` (a delete sends one hint per org and statement) and one on the contact details of `crove_kernel.party`; a stream of an org with `crm` off drops both. The new entity `crm.deal` joins the module manifest's `entities` (not legal entity scoped, audited by command).

**Import checks.** A row is classified, in this order of precedence:
1. `invalid`: empty name, or an email, phone or tax code that fails the same normalizers as `kernel.party.update`, or a field over its length. Skipped, with a fixed reason code.
2. `duplicate`: its tax code (exact, after `normalizeTaxCode`), else its email (case-folded), else its `phoneKey` equals one party's. A duplicate of an earlier row of the same file counts too. With `skip` (the default) nothing is written; with `fill_empty` only the existing party's empty fields are filled and a non-empty value is never overwritten.
3. `conflict`: its keys match two different parties (the email of one, the phone of another). Skipped and listed; "mark duplicate" is for the owner to decide afterwards.
4. `new`: everything else.

A phone or email alone is a weak key (a family shares a phone), so the preview names the key that matched and the existing party, and the person can switch a batch to `skip` for all or `fill_empty`. At most 2,000 rows and 5 MB per file (CRM-8).

## 6. UI

The CRM has no rail app of its own since [#2435](https://github.com/DOS/Ludy/issues/2435): its screens are items of the **Khách hàng & Bán hàng** group of the one Ludy Engage app (app id `social`, see [conversations.md](conversations.md) section 3), in the order **Người liên hệ**, **Cơ hội**, **Lịch hẹn** (Công ty shipped in [#2438](https://github.com/DOS/Ludy/issues/2438), after Người liên hệ), declared in `CRM_SCREENS` (`packages/kernel-contract/src/screens.ts`) with Vietnamese and English labels. The screens keep their addresses, `/o/<slug>/contacts`, `/deals`, `/bookings` and `/contacts/import`, so Home's links and the notifications still open them; the `/crm/deals` and `/crm/contacts` this section once named, and `/crm`, `/crm/bookings` and `/crm/contacts/import`, redirect to them with their search. With `crm` out of `CROVE_MODULES` none of it appears and the app keeps the groups of the modules that run. The Báo cáo item of the app has a Bán hàng tab for the deal board (the deals being followed, and what was won and lost in the last 30 days, by stage). Text is Vietnamese first, with the English translations in `apps/app/src/i18n`.

- **Deals, board view.** One column per stage in order, a header with the stage name, the number of cards and the sum of their amounts. A card shows the title, the party's name, the amount, the expected close date (in red when overdue) and the owner's initials. Drag a card to another column or to another place in its column; the move is optimistic and rolls back with a message if the server refuses (a stale version, a removed stage). Every card also has a "Chuyển giai đoạn" menu, so the board works with a keyboard and on a phone, where the columns scroll sideways. Dropping on Thua asks for a reason (optional). Won and Lost show the last 30 days, with a link to the list for all. **Built (#3478):** each closed column has a "Xem tất cả" button beside its caption that opens the list view filtered to that status, with every other condition of the bar cleared, so a deal closed 31 days ago is one press away (no server change).
- **Deals, list view.** The same deals as a table (title, party, stage, amount, expected close, owner), sortable, with cursor paging. The board and the list share one filter bar and one set of view tabs. Under 640 px the list is the default.
- **Views.** Tabs above the filter bar: "Tất cả", then the member's private views, then the org's shared ones. Changing a filter shows "Lưu thành chế độ xem"; saving asks for a name and private or shared. An owner or admin can edit a shared view.
- **Deal form.** A side panel: title, party (a search over contacts, with "Thêm liên hệ mới" inline), amount (the existing amount input), expected close, owner (default: the creator).
- **Contacts.** A table of every party with search without Vietnamese marks, a kind filter, the same view tabs, "Thêm liên hệ" and "Nhập từ tệp". A row opens a panel with the party's fields (the existing edit form), its deals with "Thêm cơ hội", its notes (the notes panel) and its timeline.
- **Import wizard.** Four steps: choose the file; map columns (guessed from Vietnamese and English headers, editable); preview (counts of new, duplicate, conflict and invalid rows, the first rows of each, the key that matched, the duplicate choice); import. A finished batch shows the counts and a download of the rejected rows.
- **Pipeline settings.** In the deals screen's menu: rename, add, reorder and remove open stages (owners and admins).

## 7. Steps (one PR each, end to end, no milestone, P2, labels `crm` and `line:notes-crm`)

Each step is built in order after the plan merges. "Protected" means the PR touches a path of the protected list (every migration, and any kernel command or other path on that list, is one): the worker reports it READY with its head SHA to the line's PO, who forwards it to the coordinator's Opus security review, and the coordinator merges. The other PRs merge after the line's PO acceptance. Right before every merge: merge `origin/main`, run `pnpm migration:rebase` (migration versions are not reserved), push and wait for green.

| Step | Scope | Protected | Exit |
|---|---|---|---|
| K1 | Deals and the pipeline: migration for `pipeline_stage` and `deal` (with purge, manifest, registry, check-union array, `db:types`); `sort-key.ts` moved to `@crove/kernel-contract`; `crm.pipeline.setup`, `crm.deal.create`, `update`, `move`, `delete`; the queries `crm.stage.list`, `crm.deal.list`, `get`, `party.deals`; screen "Cơ hội" in list view with the deal panel; deals and their events on the party's timeline | yes (migration) | A deal is created, edited, moved and deleted by a member and read back with a decimal-string amount; cross-org and viewer cases refuse; moving into Won sets `closed_at` and out of it clears it; the audit row never holds a title or amount; the org purge removes the rows; RLS, conformance, manifest and write-path suites pass |
| K2 | The board: `crm.deal.board`, drag and drop with optimistic move and rollback, the card menu, Won and Lost handling with the lost reason, pipeline settings (`crm.stage.*`) | no | e2e: create three deals, drag one to Báo giá and one to Thắng, reload, the order and sums hold; two browsers moving one card get one winner and one refusal; the board works with the keyboard and at 375 px |
| K3 | Saved views: migration for `crove_kernel.saved_view`; the Filter AST schema and scope registry in `@crove/kernel-contract`; the filter-to-SQL builder; `kernel.saved_view.*`; view tabs and the filter bar on the deals screen | yes (migration) | A private view is invisible to other members, a shared one is visible and editable only by its owner or an admin; the 31st view of a scope is refused; every operator has a test against real rows; a view cannot widen what RLS allows; an unknown field is a 422; the same filter gives the same rows on the board and the list |
| K4 | Contacts: `kernel.party.create`, `phoneKey` and its SQL twin (migration with the expression index), `crm.contact.list` with search without marks, the "Liên hệ" screen with views (scope `crm.party`), the contact panel with deals, notes and timeline | yes (migration) | Typing "nguyen" finds "Nguyễn"; a duplicate tax code refuses and names the party; the TS and SQL phone keys agree on every case of one table; a contact view works like a deal view |
| K5 | Contact import, CSV: migration for `import_batch` and `import_row`; `crm.import.stage`, `commit`, `cancel`, `preview` (the CSV is read in the browser; the rejected rows come back from the commit as row numbers and reason codes); lazy expiry of staged batches; the wizard | yes (migration) | A 2,000-row file stages and previews with nothing written to `party`; commit creates exactly the `new` rows, a second commit creates none; rows duplicate by tax code, email or phone are skipped or filled as chosen and a non-empty value is never overwritten; two parties matched by one row are a conflict; a batch past 7 days is refused and loses its rows the next time an import command runs in its org; the audit row holds counts only |
| K5b | Sweep of expired import staging across orgs: a definer for the worker (as the notes trash sweep), a daily queue and cron, declared with no egress, the invariant lists it needs | yes (migration and invariant lists) | A staged batch past 7 days in an org that never imports again loses its rows and is marked expired; the function refuses every caller but the worker login; the queue is registered with the module and dropped without it |
| K6 | Contact import, Excel: the first sheet of an `.xlsx` is read in the browser by the app's own reader (`apps/app/src/lib/xlsx.ts`: the zip's parts inflate to a bounded size, no formula is run, only the first sheet; the kernel image parses no document, gate T12), so no new dependency; a number cell's lost leading zero is put back on a phone or tax code; a sample workbook to download | no | The same contacts as an `.xlsx` and as a `.csv` give the same rows; a file that is not a workbook, an oversized one, a workbook with macros and a sheet with a formula cell are refused with a clear message (the issue asks for it; nothing in a file is ever run and no formula is calculated) |
| K7 | Close-out: an e2e of the whole slice (import, create a deal for an imported contact, move it, save a view, see the timeline), the `crm` module alone and switched off in CI, user guide entry, owner summary refreshed | no | `docker compose up` runs the flow with no external account; with `crm` off the app shows no CRM item beyond what is enabled; the slice's exit criteria below are checked one by one in the PR |

K1 to K7 and K5b (#2251) are P2 issues "Part of #2223". Anything a review finds that is not blocking goes to the Icebox as P3, as AGENTS.md says. One follow-up is already known: move `crove_social.saved_view` onto the kernel `saved_view` (Icebox, P3, after K3).

## 8. Exit criteria (slice 1)

- Every state change goes through `Runtime.execute()`; no agent writes any crm table; the invariant suites (RLS matrix, write path, conformance, manifest, org purge) pass for every new table.
- Amounts are NUMERIC and decimal strings end to end, summed in SQL per stage with no JavaScript number arithmetic.
- A member sees only their org's deals and views; a private view is invisible to the others.
- Two people moving one card never lose a move silently: one wins, the other sees a clear refusal.
- An import writes nothing before commit, never overwrites a non-empty field, never imports a row twice, and leaves no personal data in staging after commit, cancel or 7 days.
- `docker compose up` gives a working slice with no external account, and the screens work at 375 px and with a keyboard.

## 9. Decisions and open questions

Decisions the plan makes (the line's PO and the coordinator can overturn any of them before its step starts):

| # | Decision | Why |
|---|---|---|
| CRM-1 | Deals, stages and import live in the `crm` module; saved views live in the kernel | A deal is a CRM concept nothing else needs; a saved view is shared by every module that lists records, and the kernel plan already lists it as a kernel addition |
| CRM-2 | One pipeline per org and no `pipeline` table | The owner's scope says one pipeline; a table with one row per org adds commands and screens nobody uses. A second pipeline later is one migration with a backfill |
| CRM-3 | Stages are rows per org, seeded lazily with Vietnamese defaults; Won and Lost are fixed and last | A board needs ordered, renamable stages; terminal stages need fixed meaning for `closed_at`, sums and filters |
| CRM-4 | Amounts are VND only, `numeric(20,2)`, with a `currency` column checked to `VND` | Pilot customers sell in VND; the column is there so another currency is a widened CHECK and not a new column. Foreign-currency deals are an open question |
| CRM-5 | The fractional sort key moves to `@crove/kernel-contract`, not copied | The module graph forbids crm importing notes; two copies would drift. The move is a refactor with its tests, done in K1 |
| CRM-6 | Deals are not scoped to a legal entity | A deal is not a ledger fact; the entity appears with the invoice. Revisit if a firm runs several entities with separate pipelines |
| CRM-7 | Saved views hold simple ANDed conditions and one sort; the registry lives in the contract so the UI and the server cannot disagree | Study section 7 marks nested AND/OR as later; a typed registry stops a stored view from naming a field the server does not know |
| CRM-8 | Import is staged rows plus one audited command, not proposals; 2,000 rows and 5 MB per file | A person uploads, reviews and commits, so there is no tainted author; 2,000 proposals would bury the Inbox. The cap keeps a commit inside one transaction; raise it when a customer needs more |
| CRM-9 | Staging rows are deleted on commit, on cancel and after 7 days (lazy expiry in K5, a scheduled sweep in K5b) | They carry personal data; only counts are worth keeping, and the audit row has them. The sweep is a definer for the worker, as the notes trash sweep is, so it needs its own migration and invariant step |
| CRM-10 | Imported parties get `source_trust = 'external'` | A customer's spreadsheet is content from outside, as a bank statement is; no agent reads CRM data in this slice, so nothing is blocked today and the stricter default is the safe one |
| CRM-11 | Duplicates are matched on tax code, then email, then phone, and the default is to skip | Tax code is unique per org already; email and phone are weaker, so the preview shows which key matched and nothing is overwritten unless the person picks `fill_empty` |
| CRM-12 | Deleting a deal is a hard delete with an audit row | The audit log is the record; a soft-delete flag would need every query to filter it. Closed deals stay as Won or Lost |
| CRM-13 | Activity rows go on the party's timeline with fixed text and the stage name | Activity summaries never carry classified values; the party's timeline is where a booking already shows |
| CRM-14 | No new dependency for drag and drop, and a menu beside it | The native events of `social-board.tsx` already work; the menu is needed for keyboards and phones anyway |
| CRM-15 | Marking a party duplicate leaves its deals where they are | The kernel cannot reach crm tables (module graph); the deal panel shows a "duplicate of ..." hint and `crm.deal.update` moves the deal to the other party |

Open questions, each with the default the build takes if nobody answers:

| # | Question | Who | Default |
|---|---|---|---|
| CRM-Q1 | Do pilot customers sell in other currencies? | PO, from the pilot | VND only |
| CRM-Q2 | Does an import need an undo? | PO | No in slice 1; the audit row lists the counts, and wrong rows are edited or marked duplicate. A 24-hour undo needs a rule for parties that gained notes or deals since |
| CRM-Q3 | Should a won deal offer "create an invoice"? | Accounting line | Not in slice 1; a link between a deal and a sales invoice is its own plan: [crm-quotes.md](crm-quotes.md) (slice 2, quotes and sales orders from a deal) |
| CRM-Q4 | Is a pipeline of four open stages the right default for Vietnamese SMEs, and do we want a fixed list of lost reasons? | PO | The four stages of 4.1 and a free-text reason |
| CRM-Q5 | Should a person be linked to the company they work for? | PO | Answered yes by the design owner's layout of the one app (#2435, #2438): a person works at one company, section 4.6. Not in slice 1 |
| CRM-Q6 | Should the contact list hide vendors that only exist from purchase invoices? | PO | No: it shows every party; the `has_open_deal` filter and views cover the rest |

## 10. Owner decision 2026-11-25: tax-code fill, pre-meeting research, signals

On 2026-11-25 the owner (JOY), in the Claude Platform PO's chat, looked at Clay (clay.com: waterfall enrichment, the Claygent research agent, signals and intent, MCP for reps) and decided to bring three ideas into this plan, in the lean form: one-person companies and SMEs first, the smallest slice, enterprise extras to the Icebox ([#4987](https://github.com/DOS/Ludy/issues/4987)). Items 2 and 3 are the part of decisions 2 and 3 of the [study](../research/crm-reference-study.md) (section 9) that the owner approved in this scope only; the rest of those decisions still waits. All steps below are P2, labels `crm` and `line:notes-crm`, and **no milestone**, like K1 to K7 (section 7). AI rules hold throughout: model calls only in `packages/agent` through the AI budget meter; the core works with AI off; AI output is tainted data and code decides; a person approves every write, message and spend. Vietnamese summary: [crm.vi.md](crm.vi.md).

### 10.1 Tax-code fill

**Scope.** On `kernel.party.create` and edit (the contact form, the add-contact panel, the deal form's "Thêm liên hệ mới") and in the import preview, a 10-digit or 13-digit (10-3, a branch) tax code looks up the company's name, address and operating status from a public source. The result is a **proposal**: shown beside the form, filled field by field by the person, and never written over a non-empty field. A 12-digit code is a citizen ID (the company-suggest read of #2438 already refuses to look one up): it is never sent anywhere.

**Sources researched** (read 2026-11-25; "not read" means the page could not be opened from here, not that it has no terms):

| Source | What it is | Usable? |
|---|---|---|
| Casso Open Platform, IDKit business lookup ([VietQR's lookup page](https://www.vietqr.io/tra-cuu-mst), [Open Platform](https://open.casso.vn)) | `GET openapi.casso.vn/idkit/v1/business/{taxCode}`; OAuth2 client credentials, a JWT of about 15 minutes, 30 token requests per minute per IP. Answers tax code, name, address, tax office, status and a `source` field. Takes 10 digits, 10-3 digits (branch) and, on another route, 12-digit household codes. Free quota stated as 1,000 calls (individuals, households) and 5,000 (enterprises) per private key, not refilled monthly; nothing is said about price after that | **Yes, the first provider.** Terms: no terms page written for the Open Platform was found; its home page says "Cache MST 24h"; the general [Casso software terms](https://casso.vn/thoa-thuan-su-dung-phan-mem/) (2021) are for another product. It does not name where the data comes from. A person must ask Casso in writing (the support contact is on its [privacy page](https://casso.vn/chinh-sach-bao-mat-thong-tin/)) about caching, redistribution, source and household data before the docs recommend turning it on |
| VietQR legacy `GET api.vietqr.io/v2/business/{taxCode}` | The older free endpoint, no key, answers name, international name, short name, address | **No.** The page says it is kept for existing systems only and is shut off on 2026-12-31 |
| Casso's published "Public Starter Key" | A shared key printed on the lookup page | **Never used.** A shared key is another party's quota and not ours to embed; each deployment brings its own |
| GDT taxpayer lookup (`tracuunnt.gdt.gov.vn`) | The tax authority's own page; it asks for an image CAPTCHA (a bank's guide shows the "Mã xác nhận" field) | **No.** Ludy never solves a CAPTCHA (ADR-0036, ADR-0042). The page's own terms could not be read (TLS error from here) |
| National business registration portal (`dangkykinhdoanh.gov.vn`) | Public company search | **No.** [Its terms](http://dangkykinhdoanh.gov.vn/vn/gioi-thieu/1763/dieu-khoan-su-sung.aspx) (2017) bar trading in registration information without the issuing agency's approval and bar unauthorized access to the system; no API is documented. The Ministry (the support address is on that terms page) is the one to ask if a registry source is wanted later |
| masothue.com and similar aggregators | Commercial sites that republish registry data | **No.** The site refused our fetch (403), its terms were not read, and its robots.txt disallows `/Ajax/*`; scraping a third party is not a design |

Decree 168/2025/NĐ-CP (business registration) and its amendment of 2026-07-23 are listed on the portal, but their text on access to registry data could not be read here; if a registry source is wanted, a person reads them first.

**Design.**
- **A pluggable provider behind a config switch.** `TaxLookupProvider` in `packages/kernel` with `off` (the default: no network, the lookup is hidden, `/api/config` says so, as ADR-0042 does for its fetch) and `casso`. `TAX_LOOKUP_PROVIDER=off|casso`; the app id and secret come from the deployment environment, never the repository. A deployment of the private Crove Cloud layer may plug its own provider behind the same interface; nothing here names a DOS service, so `docker compose up` works with no account and no network. A second switch per org (owner or admin, default off) says in words that the tax code is sent to the provider.
- **The call.** A command `kernel.party.tax_lookup` (members, admins, owners; refuses agents) declared `sideEffect: 'external'`, which writes nothing to `party` and answers the proposal. It goes out only through `guardedRequest` (`packages/kernel-runtime/src/egress.ts`) to the provider's fixed host, https, 64 KB, 5 s, no redirects. A 429, a timeout or an error is "tạm thời không tra được" and never blocks saving.
- **Rate limit and cache.** Per org: 30 lookups an hour and 200 a day, per member 10 a minute; a provider 429 backs the whole deployment off for 60 seconds; the deployment warns the owner at 80% of the provider's quota. A per-org cache (`ludy_kernel.tax_lookup_cache`, 24 hours for a hit, as the provider advises, and 1 hour for "not found") means a repeated lookup makes no call and does not count against the limit.
- **Personal data (Law 91/2025/QH15 and Decree 356/2025/NĐ-CP, in force 2026-01-01, which replaced the Decree 13/2023/NĐ-CP the owner named; see [payroll.md](payroll.md) row 21; a lawyer, #62, confirms).** A company's name, address and tax code are not personal data. A household business (hộ kinh doanh) is run under its owner's personal tax code and its name often carries the owner's name, so its answer can identify a person. So: (a) a 12-digit code is never sent; (b) a result that names a household business (a name that starts with "Hộ kinh doanh" or "HKD", or a provider flag) is shown once and **never cached or stored**; (c) what is stored is only the cache row above (tax code, name, address, status, fetched time), with class markers in the personal data registry, and the cache rows are deleted when the party is erased, with the org purge, and by the daily sweep when they expire; (d) the audit row says that a lookup ran and the tax code's class, never a name or an address; (e) the status is shown with its date and **not saved** anywhere (the party has no status column). The party itself is as today: the person's accepted values are written by their own `kernel.party.create` or `update`.
- **Import.** The preview looks up at most 50 rows per batch, cache first; the rest say "chưa tra". An accepted value goes into the staged row (the 7-day expiry of section 4.4 already covers it) and only into an empty field.

**The AI coworker.** None. The lookup is deterministic and the core works with AI off. Tidying the address with a model (street, ward, province) is a later extra in the Icebox (section 10.4): its output would be checked by code to carry the same digits and words, and a person would accept it.

| Step | Issue | Smallest slice | Acceptance in brief | Files | Protected |
|---|---|---|---|---|---|
| TC1 | [#4988](https://github.com/DOS/Ludy/issues/4988) | The provider interface, `off` and `casso`, the command, the org switch, the guarded call, the rate limit, the cache table | Off by default and no request leaves; 10 and 13 digits answer, 12 is refused before a call; redirects and private addresses refused; limit and cache proven; household result never cached; cache erased with party and org; Casso's written terms asked for | `packages/kernel/src/tax-lookup.ts`, `personal-data.ts`, `manifest.ts`, `kernel-contract`, `apps/kernel/src/config.ts`, one migration, self-host docs | yes (migration) |
| TC2 | [#4989](https://github.com/DOS/Ludy/issues/4989) | The card on the party forms: fill per field, never over text, a status chip | Two clicks fill an empty form; non-empty untouched; off or failing shows one line and the form works; taken code still names the party; keyboard and 375 px | `party-edit.tsx`, `add-contact-panel.tsx`, `deal-party-new.tsx`, `tax-lookup-card.tsx`, i18n | no |
| TC3 | [#4990](https://github.com/DOS/Ludy/issues/4990) | A suggestion on preview rows with a code and a missing name or address, 50 per batch | 120 codes make at most 50 calls, a rerun makes none; no overwrite; lookup off leaves the wizard unchanged; staging still vanishes | `contact-import.tsx`, `modules/crm/src/import.ts`, i18n | no |

Milestone: none. Priority: P2.

### 10.2 Pre-meeting research

**Scope.** Today a brief exists only for a confirmed booking linked to a deal (#3115, [calendar.md](calendar.md) "Meeting brief as built"), and Meetings has Vy's brief for a series (L7). This adds the same preparation for any upcoming calendar or meeting event with a contact: the deals, quotes, invoices and recent conversations, and optionally the company's public website, ending as a **draft** in the meeting's notes. A person sees it; nothing is sent.

**Smallest slice, in two steps.**
1. **PM1, facts by code.** `crm.contact.meeting_facts` finds the contacts an event names (an attendee email equal to a party's email, case-folded, at most 3 per event) and reads, under the member's own row security: open deals, the latest sent quote, the invoices as counts, dates and amounts only (a finance read declared in `@ludy/kernel-contract`, so the CRM reads no finance table), and the newest 5 inbound messages the member may read (while the org lets customers' words reach a model, as in #3115). A card on the event lists them; "Giữ làm bản nháp" stores them as the member's own draft on the meeting (the draft rows of Vy's other results, ADR-0049 option (a)); a second click puts the draft into the notes.
2. **PM2, Dy's words and the website.** On one click of the member ("Nhờ Dy chuẩn bị", so the person approves the spend) Dy writes a summary and 2 to 3 points to raise. One metered call, outside any transaction, feature key `crm.meeting_research`: its own line in `AI_FEATURES`, counted in the CRM's budget. The website is read only if the member confirms its address (taken from the email domain; a free-mail domain gives none): one GET of the home page through `guardedFetch` (https, 200 KB, 5 s, no redirects off the host), text extracted by code, at most 3,000 characters to the model, fenced as untrusted data (ADR-0018, `tools: []`), and nothing stored but what the draft quotes.

**The AI coworker.** Dy (the sales coworker) writes the words; code builds every fact. The output is tainted: the whole brief is refused, never repaired, when it holds a figure, link, handle or capitalised name that the facts and the page do not hold, and a line taken from the page must be a verbatim phrase of the fetched text (at most 2, each marked "từ trang web của họ"). With AI off, no endpoint, the budget spent, too many asks, a failed call or a refused brief, the card shows the PM1 facts and one line saying which, and no call is made. Personal data: the draft carries the contact's deal and message facts, is erased with the contact, and the page text is not kept.

| Step | Issue | Acceptance in brief | Files | Protected |
|---|---|---|---|---|
| PM1 | [#4991](https://github.com/DOS/Ludy/issues/4991) | A matching attendee shows facts, none shows nothing; row security decides; no email, phone, address, tax code or bank account; the draft is private until put in the notes and erased with the contact; the same with AI off | `modules/crm/src/meeting-facts.ts`, `kernel-contract`, a finance read, `modules/meetings` drafts, `meeting-brief.tsx`, `meeting-detail.tsx` | only if it adds a migration |
| PM2 | [#4992](https://github.com/DOS/Ludy/issues/4992) | Fallback to the facts on every failure; an injection fixture changes nothing; a private address, redirect, 403, 429 or challenge page stops the fetch only; metered under `crm.meeting_research`, `meter-coverage` passes; the member sees the address before the fetch | `packages/agent/src/meeting-research.ts`, `meter.ts`, `apps/kernel/src/crm-meeting-research-ai.ts`, `meeting-brief.tsx` | no |

Milestone: none. Priority: P2.

### 10.3 Signals: attention list

**Scope.** A small list ("Cần chú ý") on the contact, and later on Home, that tells the member when a customer acts, built only from events Ludy already records. No external intent data, no bought data, no third-party tracking (no email open pixels): those are in the Icebox.

**What exists and is reused.** The next steps of stale deals and unanswered or expiring quotes (4.4a, raised daily); Home's "Hôm nay cần bạn"; Vy's cross-app signal rules and their reads (V4, V5, rule 4: [vy.md](vy.md) C4), joined by party id without one app reading another's tables; the quote link's `first_viewed_at` and `views` ([crm-quotes.md](crm-quotes.md) 4.5); the sign module's `link_viewed` event; the follow-up draft `crm.followup.source` and `crm.next_step.draft` (4.4b).

**Smallest slice, in two steps.**
1. **SG1, on the contact.** `crm.party.attention` (R0, refuses agents) answers up to 10 items for one party, computed on read under the member's row security, newest first: `quote_viewed` (the customer opened a sent quote in the last 7 days and has not answered), `quote_expiring` and `quote_unanswered` (the existing open next steps), `customer_replied` (an inbound message after 7 or more quiet days; a constant, as the Vy rules use). An item is a kind, a date and ids, never text. A small per-member table records "Đã xem" so an item returns only on a newer event.
2. **SG2, on Home.** The same items across contacts (at most 5, one per contact) in "Hôm nay cần bạn", through the kernel's signals composition (Platform's shared core), with two more items joined by party id: `invoice_overdue` from `finance.signals.overdue_receivables` and `envelope_opened`, a new read `sign.signals.opened` (ids and dates; a signer's email equal to the party's email; no matching party, no item).

**The AI coworker.** Dy may suggest the next step: "Gợi ý bước tiếp" opens the existing follow-up draft, which gains the reasons `quote_viewed` and `customer_replied` (wording only; code supplies the facts). The member edits and sends it. The list and Home call no model, so the core works with AI off.

| Step | Issue | Acceptance in brief | Files | Protected |
|---|---|---|---|---|
| SG1 | [#4993](https://github.com/DOS/Ludy/issues/4993) | Each kind tested on real rows; an unreadable conversation gives no reply item; "Đã xem" is per member and clears on a newer event; no customer IP or agent read; the table has tenancy, purge and manifest entries | `modules/crm/src/attention.ts`, `followup-source.ts`, `kernel-contract`, a migration, `contact-attention.tsx`, `contacts.tsx`, `packages/agent/src/crm-followup.ts` | yes (migration) |
| SG2 | [#4994](https://github.com/DOS/Ludy/issues/4994) | No finance or sign access, no item; strict schemas carry no text; capped and cut before listing; one batched read per source; `unchecked` over a grant that cannot read the books | `packages/kernel/src/signals.ts`, `kernel-contract/src/signals.ts`, `modules/sign`, `today-list.tsx` | shared core: Platform PO review |

Milestone: none. Priority: P2.

### 10.4 Not taken from Clay

| Not taken | Why |
|---|---|
| A data marketplace or waterfall over several paid providers, credits | Enterprise scale, and a paid third-party data bill nobody asked for; the lean rule |
| Bought or scraped lists; job-change, funding and website-visitor intent signals | Personal data of people with no relationship to the org: Law 91/2025/QH15 and Decree 356/2025/NĐ-CP (earlier Decree 13/2023/NĐ-CP) ask for a lawful basis and purpose that a bought list does not have; not a monthly task of a small business |
| Third-party tracking (email open pixels, visitor identification) | Same reason; the signals above use only events on Ludy's own links |
| Automatic outbound sequences, unattended sending | A person approves every message (AGENTS.md) |
| Syncing contacts to ad audiences | The ad platforms' terms and the same personal-data limits; Ads has its own plan |
| A research agent that browses many sites by itself | PM2 reads one page a person confirmed, fenced as untrusted |
| Enrichment tables of thousands of rows | Enterprise scale; TC3 stops at 50 rows a batch |

Filed as one Icebox issue, P3: [#4995](https://github.com/DOS/Ludy/issues/4995), together with the small extras that may come later on a real request (address tidy-up with the model, a wake-driven preparation of the meeting draft by Dy as a connected coworker, a second tax-code provider behind the TC1 interface, a setting for the 7 quiet days).

### 10.5 Order and what a person must do

Order: TC1, then TC2 and TC3; PM1, then PM2; SG1, then SG2. The three lines are independent and may run in parallel; each step is one PR, end to end. Three things only a person can do: ask Casso in writing for the Open Platform's terms (caching, redistribution, data source, household data) before the docs recommend `casso`; a lawyer (#62) checks the household-business handling against the personal data law; and an owner or admin of a deployment brings their own provider key.

## 11. Owner decision 2026-12-06: Quiet past customer check-in (`crm.customer_quiet`, #6831)

Approved in the Engage PO popup on 2026-12-06 as part of [#3857](https://github.com/DOS/Ludy/issues/3857) (Dy and Uy work Engage end to end through MCP, ADR-0051 decision 13).

- **Deterministic rule:** A past customer (canonical party via `COALESCE(party.duplicate_of, party.id)`, not PDPL-erased) qualifies when all four hold:
  1. At least one won deal (`pipeline_stage.kind = 'won'`, `closed_at IS NOT NULL`).
  2. No contact for at least 60 days across all conversations of that customer (any channel) and the latest won deal's `closed_at`.
  3. At least one active, verified (`sender_unverified = false`), repliable Email (`kind = 'email'`, `provider = 'email'`) or Telegram (`kind = 'direct'`, `provider = 'telegram'`, `chat_state = 'on'`, not a 24h Business thread `b:*`, reply window not expired) thread with a non-erased `conversation_identity`. Other chat channels are excluded because their platform reply windows are shorter than 60 days.
  4. Customer has not opted out: no live `ludy_kernel.mail_suppression` (`scope IN ('all', 'marketing')`) matching any party email, email contact point, or email conversation identity hash, and no `ludy_email.subscription` with `status = 'unsubscribed'` (checked via `@ludy/kernel` when the Email module is installed).
- **Wake event (`engage.customer_quiet`):** Surfaced through `crm.wake.facts` (`quietCustomers`) under `ludy.engage.write` (gated on the Social Inbox app being enabled) with ids, channel enum (`email` or `telegram`), and `last_contact_on` only (zero customer names, deal titles, email addresses or message text). Keyed by `(party_id, last_contact_on)` so Dy is woken at most once per 60-day quiet window per customer.
- **AI part and human approval:** Dy reads the deal and thread through existing MCP read tools as tainted data, drafts a short one-to-one check-in reply, and submits a single-customer proposal via `ludy_conversation_reply` (`kernel.conversation.reply_approved`). Never a bulk send; a person approves before the message is sent.
- **AI off:** The same deterministic rule backs `crm.quiet_customers.list` (owners and admins, who bypass per-channel access RLS so hidden channels cannot distort the 60-day recency check) and renders the "Khách cũ lâu chưa liên hệ" section on the CRM Deals -> Next Steps screen so a person can open each thread directly with AI off.
- **Person-only dependency:** Lawyer check under Decree 91/2020/ND-CP on anti-spam commercial messages ([#62](https://github.com/DOS/Ludy/issues/62)).

## 12. Due back per booking type (`engage.customer_due_back`, #8179)

Approved in the Engage PO popup on 2026-12-12 from the 13-item Engage brainstorm (ADR-0051 decision 13). Built for repeat-visit businesses (salons, spas, dental and nail shops, car care, tutors) with zero required setup.

- **Deterministic rule:** A canonical customer (`COALESCE(party.duplicate_of, party.id)`, not PDPL-erased) is due back for an active booking event type (`ludy_crm.event_type.active = true`) when all of the following hold:
  1. Verified, confirmed, ended bookings (`status = 'confirmed'`, `ends_at <= now()`, `party_unverified = false`, excluding cancelled and future no-show rows from [#8185](https://github.com/DOS/Ludy/issues/8185)), collapsed to distinct Vietnam calendar visit days so same-day bookings never produce a 0-day gap.
  2. No upcoming confirmed verified booking of that event type for any party in the canonical cluster (`ends_at > now()`, `party_unverified = false`).
  3. Latest attended booking is not snoozed (`due_back_snoozed_until IS NULL OR due_back_snoozed_until <= now()`).
  4. Due day (`due_on`, Vietnam calendar):
     - **Zero-setup personal cadence (default):** requires at least 2 distinct visit days; `due_on = last_visit_day + (last_visit_day - prev_visit_day) + 7`. Example: bookings on day 0 and day 28 become due on day 63 (gap 28 + 7).
     - **Optional event-type cadence (`ludy_crm.event_type.due_back_days`, 1 to 365):** replaces the personal gap (`due_on = last_visit_day + due_back_days`) and applies even after a single attended visit.
  5. **Lookback window:** `due_on <= today_vn` and `today_vn - due_on <= 60` days so an old backlog does not flood Home or Dy. Because `due_on` never moves during the window, each customer and event type wakes Dy at most once per due window; a new confirmed booking clears it immediately.
  6. **Exclusions:** PDPL-erased contacts, Email unsubscriptions (`ludy_email.subscription.status = 'unsubscribed'`), and mail-suppressed contacts (`ludy_kernel.mail_suppression`, scope `all` or `marketing`). Because `mail_suppression` carries `mcp_sealed_closed`, the wake sweep post-filters `crm.wake.due_back` results outside `mcp_company` via SYSTEM-only `kernel.mail.suppressed_parties`, fail-closed on error.
- **Wake event & MCP flow:** `crm.wake.due_back` (`access: ['owner', 'admin']`, `mcp: { scope: 'ludy.read' }`, company grants alone) returns strictly `{ partyId, eventTypeId, lastBookingId, dueOn }` bounded by `ENGAGE_WAKE_ROWS_MAX` / `ENGAGE_WAKE_PAGES_MAX` off the partial index `booking_due_back_idx`. `engage.customer_due_back` (`ludy.engage.write`, key `engage_customer_due_back:<party_id>:<event_type_id>:<due_on>`) carries only `{ party_id, event_type_id, last_booking_id, due_on }`. Dy inspects booking history via `ludy_bookings_list` (extended with optional `partyId` filter), checks open times via `ludy_booking_slots`, and proposes a one-to-one invitation via `ludy_conversation_reply` (`R2 external`) or a confirmed slot via `ludy_booking_create` (`R2 external`). Never a bulk send; ZNS (`ludy_booking_zns_remind`) is never used for due-back marketing; nothing reaches a customer without a person's approval.
- **AI off:** The same deterministic rule backs `crm.due_back.list`, `crm.due_back.snooze` (7, 14, or 30 days on the latest attended booking), the Home flag (`crm.today`), and the "Khách đến hẹn quay lại" section on CRM Deals -> Next Steps so an owner or admin can open the thread or contact to invite them, or snooze, with AI off.
- **Person-only dependency:** Lawyer check under Decree 91/2020/ND-CP and personal-data rules ([#62](https://github.com/DOS/Ludy/issues/62)), same as section 11.

## 13. Referrals (`engage.referral_won`, #8184)

Small Vietnamese businesses rely heavily on word of mouth. Tracking who referred a deal and thanking them when the deal closes works with zero setup and no reward/money ledger (no commission, payout, or voucher logic):

- **Referrer on a deal:** `ludy_crm.deal` carries one optional contact (`referred_by_party_id`, labeled "Người giới thiệu" on the deal create/edit form and read-only sheet). Self-referral (`referred_by_party_id = party_id`, directly or after resolving `duplicate_of`) is refused (`DEAL_REFERRER_SAME_AS_CUSTOMER`, 422), and erased or foreign-org referrers are refused (`PARTY_NOT_FOUND`, 404).
- **Contact referral counts:** A batched RLS-scoped helper (`resolvePartyReferralCounts` in `@ludy/kernel`) rolls up referrals by canonical referrer and canonical referred customer across `crm.contact.get`, `crm.contact.list`, `ludy_parties_list` (`kernel.mcp.parties`), and `ludy_party_timeline` (`kernel.mcp.party_timeline`) as `referrals: { customers, won }`. On the contact sheet Overview tab it renders as "Đã giới thiệu: N khách, M thành công".
- **One-time win signal:** Moving a deal with a non-null referrer into a `won` stage stamps `referral_won_at` once (enforced immutable in `mcp_deal_grant`), writes one `deal.referral_won` activity on the referrer's timeline, surfaces one Home line (`crm.referralThankYou` linking to `/contacts?c=<referrerPartyId>` for non-viewers within a 7-day lookback), and emits one `engage.referral_won` wake event (`{ deal_id, referrer_party_id, won_on }`, ids and Vietnam date only, seen-key `engage_referral_won:<deal_id>:<won_on>`). Moving a won deal back to open and winning it again never stamps or raises any of them twice.
- **MCP and Dy:** `ludy_deal_create` and `ludy_deal_update` accept optional `referredByPartyId`. On any open deal where `referred_by_party_id` is empty, Dy may fill it via `ludy_deal_update` (marked `referredByOrigin: 'mcp'` and `tainted: true`, without modifying other columns or overwriting an existing referrer). When `engage.referral_won` fires (`crm.wake.referrals`, company grants alone, owner/admin access, excluding PDPL-erased referrers), Dy inspects the deal (`ludy_deal`) and referrer timeline (`ludy_party_timeline`) and proposes a personal thank-you via `ludy_conversation_reply` (`R2 external`) or a follow-up task via `ludy_conversation_follow_up` (`R1`) when no open thread exists. Nothing reaches anyone without a person's approval.
- **AI off:** A person picks "Người giới thiệu" on the deal screen, sees the "Cảm ơn người giới thiệu" line on Home and the referral counts on the contact panel, and thanks the referrer by hand.

## 14. Customer price and provisional stock lookup (`ludy_items_list`, #6821)

Approved on 2026-12-06 (Engage PO popup; ADR-0050 A3 amendment; unblocked 2026-12-22): when customers ask "còn hàng không, giá bao nhiêu", Dy reads customer-facing item records through `ludy_items_list` (`crm.mcp.items_list`) and drafts a reply proposal via `ludy_conversation_reply`.

- **Cross-module read boundary:** `crm.mcp.items_list` calls the narrow Finance MCP read port `finance.mcp.stock_items` via `ctx.query` only when Finance is installed and enabled (returning `financeEnabled: false` and an empty `items` array when off), never raw SQL against `ludy_finance.*`.
- **Strict projection and grants:** Both queries require owner/admin company grants holding `ludy.engage.write` (read-only grants, member-bound grants, member/viewer roles, and browser sessions are refused). They project only `{ id, sku, name, unit, onHand, onHandAsOf, stockStatusNote: 'on_hand_now', lastSoldPrice, currency, tainted: true }`, with `onHand` and `lastSoldPrice` as decimal strings (never JS numbers) and zero cost price, purchase price, COGS, or profit margin.
- **Deterministic reply approval card check:** Every numeric price/stock figure in an AI reply proposal citing items (`citedItemIds`, plus defense-in-depth on stock-quantity cues and active item mentions) is checked against authoritative `onHand` and `lastSoldPrice` values using `Decimal`. Any ungrounded figure or unconditional stock-availability promise ("đảm bảo còn hàng", "chắc chắn còn", etc.) displays a visible red flag on the Inbox approval card and blocks one-click approval (both in UI and on `kernel.conversation.reply_approved`).
- **AI off:** Staff answer customer price and stock questions manually through `kernel.conversation.reply` as today.



