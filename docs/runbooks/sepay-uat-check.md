# Runbook: the SePay sandbox check, before the SePay bank feed is offered to a real customer

Why this exists: the SePay bank feed adapter ([#5492](https://github.com/DOS/Ludy/issues/5492), design in [ADR-0039](../adr/0039-bank-feed-connectors.md) and [the research](../research/bank-feed-aggregators-2026-11.md)) was built from SePay's public documentation and tested only against a recorded-shape fake. The facts the pages leave open are listed in the header of `packages/bank-feed/src/sepay.ts` and marked "to confirm". This runbook is how they are settled, by one run against SePay's sandbox, with the answers written down. The run is the coordinator's, with a sandbox token the owner makes; this file is the agent part (slice S5 of [#5492](https://github.com/DOS/Ludy/issues/5492)).

Nothing here moves money. The adapter reads two endpoints (the bank accounts a token reaches, and the transactions of one account) and names no other SePay path. A SePay v2 token has no permission levels, so **the run only reads: nobody calls a refund, order, QR or any other SePay endpoint with the sandbox token, even to see what happens.** Check 4 is looking at SePay's pages and portal, not calling.

## Who does what

| Step | Who | What they hand over or write |
|---|---|---|
| Write to SePay and ask whether a seller may give its API token and webhook to third-party software without an agreement between SePay and Ludy's owner (research, item 1). It gates offering the feed to a real company, not this run. | the owner (a draft is in the [#5492](https://github.com/DOS/Ludy/issues/5492) comments) | SePay's written answer, kept on the issue. |
| Create a SePay sandbox account and an API token for it | the owner | Nothing in chat or an issue. The token (and the webhook Secret Key, from check 6) go to the coordinator only through the [secret procedure](../contributing.md#production-secret-and-credential-steps). |
| Start the test machine with the sandbox settings and run the checks below (checks 0 to 3 and 5 with [the helper](#the-read-only-helper-for-checks-0-to-3-and-5)) | the coordinator, on a test VM the owner approved | The notes of each check (the table at the end) on [#5492](https://github.com/DOS/Ludy/issues/5492). |
| Bring one real bank statement file of each bank the pilot uses (check 1) | the owner | The file stays with the owner or the accountant; only the comparison result is written down. |
| Look at what the feed booked and say whether it is right | the accountant ([#61](https://github.com/DOS/Ludy/issues/61)) | A yes or a no per line they checked, in a comment on [#5492](https://github.com/DOS/Ludy/issues/5492). |
| File an issue for every finding that changes the design | the coordinator | An issue linked from [#5492](https://github.com/DOS/Ludy/issues/5492). |

## The rules of the run

- **Never on the pilot host and never on a public deployment.** `BANK_FEED_SEPAY_SANDBOX=true` is refused by a deployment with a public address (`PUBLIC_URL` that is not a local address), as Tingee's UAT switch is. See "Known constraint" below.
- **Settings of the test machine:** `BANK_FEED_SEPAY=true`, `BANK_FEED_SEPAY_SANDBOX=true` (the adapter then calls `userapi-sandbox.sepay.vn` instead of `userapi.sepay.vn`), and `CREDENTIAL_KEY` or `CREDENTIAL_KEY_FILE` (the token is sealed per connection). Take them off when the run ends.
- **No secret is written anywhere:** not the API token, the webhook Secret Key, the hook key or the webhook address (it contains the key), not a full account number, not a payer's name. Write what was seen in words, and a date.
- **Test data only.** The sandbox holds no real money; the statement file of check 1 is a real one but only the comparison of its reference column is recorded.
- **Read the facts from the screen, not from the code.** Each check says what Ludy assumes today; the point is to find where SePay's answers differ.

## The read-only helper for checks 0 to 3 and 5

`tools/ops/sepay-uat-read.mjs` runs the part of checks 0, 1, 2, 3 and 5 that only reads, against the SePay **sandbox**, through the adapter that already exists (the two read paths, no other SePay endpoint), and prints each check in plain words and one block to paste on [#5492](https://github.com/DOS/Ludy/issues/5492). The coordinator runs it on the test machine:

```
SEPAY_UAT_TOKEN=<the sandbox API token> node tools/ops/sepay-uat-read.mjs
SEPAY_UAT_TOKEN=<...> node tools/ops/sepay-uat-read.mjs --checks 0,2        # only some checks
SEPAY_UAT_TOKEN=<...> node tools/ops/sepay-uat-read.mjs --limits            # adds check 5
```

- **The token** comes from the environment variable only (set it through the [secret procedure](../contributing.md#production-secret-and-credential-steps), never in chat or an issue; there is no argument for it). The helper never prints it, not even in part, and writes no file.
- **Host:** the sandbox only. `SEPAY_UAT_HOST` is not needed; when it is set and is not `userapi-sandbox.sepay.vn` the run is refused.
- **What it prints:** counts, dates and words. An account number is cut to its last 4 digits; no holder name, no amount and no transaction text. Paste the block it prints into the comment of the run; it follows the table at the end of this page. Read it before pasting.
- **What it judges, and what stays by hand:**
  - Check 0: the token is accepted, the number of active accounts, a wrong token is refused as 401. By hand: a token with no active account.
  - Check 1: facts only (the lines read, how many references look like SePay's own id because `reference_number` was empty, the reference length range). By hand: the comparison with each bank's statement file, by the accountant, which decides the check.
  - Check 2: the same account ids on two reads. By hand: a rotated token, an account switched off and on.
  - Check 3: oldest first, no duplicate lines inside a pull, what the next pull re-reads. By hand: the transaction at a window's last second, and the sort the answer itself uses (the adapter sorts the lines itself, so the helper cannot see it).
  - Check 5 (`--limits`): a short burst of the account-list read from two adapters at once, whether SePay answered 429 and sent `Retry-After`, and that a call after a pause succeeds. It is off unless asked for.
  - Checks 4, 6 and 7 are not run by the helper.
- **Tests:** `tools/test/sepay-uat-read.test.ts`, against the fake SePay of the adapter's tests, including that the output holds no token (checked on every path), no full account number, no holder name and no transaction text, and that the source writes no file.

## Known constraint to settle before checks 6 and 7

The checks that need SePay to reach Ludy (a real signed webhook) need an address on the internet, while the sandbox switch refuses a deployment whose `PUBLIC_URL` is public. The same two ways as in [the Tingee runbook](tingee-uat-check.md#known-constraint-to-settle-before-check-4-and-5) apply: a tunnel the tester controls (nothing changes in code), or a separate, labelled change to the guard, which is an owner decision with a security review and never part of this run. The Accounting PO chooses when the run is scheduled. Checks 0 to 5 need neither: they only need the test machine to reach SePay.

## The checks, in order

For each, "Ludy assumes" is what the code does today; the check proves or disproves it.

### 0. The connection works, and a token with no active account is refused

- **Ludy assumes:** one read of the account list tests the token and names the connection (`sepay-` and the lowest active bank account id); a refused token (HTTP 401) is "SePay did not accept this API token"; a token that lists no active account is refused with its own sentence and nothing is sealed.
- **Steps:** on the test machine, Settings, bank feeds, "Kết nối SePay": paste the sandbox token and connect; wait for the first sync. Then, with a sandbox account that has no active bank account (or the same token after the bank account is switched off in SePay), connect again.
- **Evidence:** the date, the count of accounts listed, the status (`active`), and the two refusals (a wrong token; a token with no active account) in words. If the token is refused as 403 or another code, write which: only 401 is treated as "the token is wrong" today.

### 1. Does `reference_number` equal the reference printed on each bank's statement file? (the top risk)

- **Ludy assumes:** a line's reference is SePay's `reference_number` (1 to 100 characters), else its own `id`. A line that arrives by the feed and again by a statement file is recognised as one only if the two references are equal, because a feed line has no running balance to match on (`accumulated` is not trusted: it is 0 for NAPAS static QR).
- **Steps:** (a) in the sandbox, take the transactions SePay gives for one account over a few days (if the sandbox cannot show a bank's real references, say so, and repeat this check on the first real connection with the accountant); (b) take that bank's real statement file for any matching days (the owner hands it to the accountant, not into Ludy); (c) compare, for five or more lines, the `reference_number` SePay shows with the reference column of the file.
- **Evidence:** per bank, the date and one of: "equal on all N lines", "different on M of N lines" with a plain description of how they differ (a prefix, longer text, a different number), and how many lines had an empty `reference_number`; never the numbers themselves.
- **If they differ or are often empty:** the cut-over rule of the design (from the cut-over date, statement lines for that account are skipped) is the protection, and the finding is an issue to revisit it. Do not offer the feed for that bank until the accountant agrees.

### 2. Are the bank account ids stable, and does a rotated token list the same ones?

- **Ludy assumes:** an account's `id` never changes, the same token lists the same ids on every call, and a new token for the same SePay accounts lists the same ids, so it reconnects the same connection. The connection is keyed by the lowest active id.
- **Steps:** list the accounts twice, a day apart if the sandbox allows; create a second token for the same sandbox account, connect with it, and look at whether the card shows one connection (updated) or two; switch an account off and on again in SePay and list again.
- **Evidence:** "same ids", "same connection after a new token", and what happened when an account was switched off (is it dropped from the list, does the lowest id change). If ids are not stable, the finding is an issue to key the connection differently.
- **Also:** are the account and transaction `id` values strings? (Ludy reads them as strings.)

### 3. The shape, filters, order and paging of the transactions list

- **Ludy assumes:** the `data` list and `meta.pagination` (`total`, `has_more`) shape the pages show; the filter names `active`, `bank_account_id`, `transaction_date_from`, `transaction_date_to`, `transaction_date_sort`; the date format `YYYY-MM-DD HH:mm:ss` in Vietnam time and whether the end second is inclusive; `per_page` up to 100; windows of at most 10 days; the first pull is 31 days; a later pull starts two days before its last line.
- **Steps:** from an account with at least 101 sandbox transactions in a window (make them in the sandbox if needed), run a sync twice and read the sync note on the card; then add one new transaction and sync again; try a window that ends exactly on a transaction's second.
- **Evidence:** whether the first sync reached `total`, whether the second stored nothing twice, whether the new transaction arrived once, whether the transaction at the window's last second was stored once (inclusive end) or twice or never, and whether `transaction_date_sort=asc` is honoured. Write "no duplicate lines" or the exact symptom.

### 4. What the token can reach, read from SePay's pages (do not call)

- **Ludy assumes:** the token "has no permission scopes" and "has full access" (SePay's token page), so a stolen token is broader than read; Ludy mitigates with sealing, worker-only opening, two read paths in code and the guide text.
- **Steps:** read SePay's API pages and the portal's token screen (not call anything): what the token can reach beyond reads (the changelog lists a Refunds API and payment orders), whether a read-only or scoped token exists in the sandbox now, and which plans have API Access (the guide says the SHOP plan has none).
- **Evidence:** a plain list: "token can also: ...", "scoped or read-only token: yes or no", "plans with API Access: ...". If a read-only token exists, the finding is an issue to ask sellers to use it.

### 5. Limits, and the 429 answer

- **Ludy assumes:** 3 requests a second per source address, shared by every connection of a deployment; calls are 400 ms apart in a process; a 429 is "retry later" for the job; answers are capped at 2 MB.
- **Steps:** connect two sandbox connections (two tokens) and sync both at once; read the sync notes.
- **Evidence:** whether SePay answered 429 at any point, whether it sent `Retry-After`, and whether the job recovered on the next run. Write the exact status and the header's presence, not the content.

### 6. The webhook: signature, window, headers, retries and the Secret Key (needs the constraint above)

- **Ludy assumes:** the signature is HMAC-SHA256 over `<timestamp>.<raw body>` with the webhook's Secret Key, sent as `X-SePay-Signature: sha256=<hex>` with `X-SePay-Timestamp` in Unix seconds, valid for 5 minutes; Ludy answers `{"success": true}` with 200, which SePay reads as delivered; SePay retries failures; the body names no client; there is no address validation request.
- **Steps:** in Ludy, connect with the sandbox token, then "Webhook", create the address; in SePay create a webhook with that address, choose signature authentication and take its Secret Key; connect again in Ludy with the same token plus the Secret Key (the same connection must update); make a sandbox transaction so SePay sends a webhook; look at the webhook note on the card (last notice, refused count) and at the worker's counts line (verified, refused and dropped, never the body).
- **Evidence:** "verified" or "refused" for each notice, and three or more good notices in a row; the exact names of the headers SePay sent and the format of the signature and timestamp; whether SePay asked anything of the address before saving (a validation request); whether a retry is re-signed with a fresh timestamp or keeps the first one (a retry after more than 5 minutes with the old timestamp is refused today, and only the daily pull makes up for it); what SePay does when Ludy answers something else; the names of the screens and fields in SePay's portal for the webhook and its Secret Key (the guide says them in general terms and needs the real names). If SePay shows the webhook only with its own authentication kinds (for example an API key header) and not a signature, write that: the design then changes and is a security decision.

### 7. A statement imported over the feed (the double booking test), and a VA-only account

- **Ludy assumes:** when an account is mapped to the feed with a "from" date, a statement import skips that account's lines from that date on, and the feed skips lines before it; a `va_only` account reads nothing on its main number, and the screen names it "(VA only)".
- **Steps:** map one account with a from date in the middle of the test data; import a statement file for the same account over the same days; count the lines. If the sandbox has a VA-only account, list it and look at how its transactions appear.
- **Evidence:** the count from the feed, the count from the file, and whether any line is in both. The accountant checks the bank lines screen and says whether the total matches the bank. For VA-only: where its transactions appear, in words.

## What to write back, and where

On [#5492](https://github.com/DOS/Ludy/issues/5492), one comment per run, using this table. A finding that changes the design gets its own issue and a link here.

| Check | Date | What was seen (no secrets) | Ludy's assumption held? | Issue filed |
|---|---|---|---|---|
| 0 Connection, no-account token | | | | |
| 1 Reference (per bank) | | | | |
| 2 Account ids, rotated token | | | | |
| 3 Shape, filters, order, paging | | | | |
| 4 What the token can reach | | | | |
| 5 Limits and 429 | | | | |
| 6 Webhook: signature, headers, retries, Secret Key | | | | |
| 7 Statement over feed, VA-only | | | | |

## When the run ends

1. In Settings -> Bank feeds, click **Ngắt kết nối** (**Disconnect**) on the sandbox connection(s) and confirm, so the sealed token and webhook address are removed from the database; then remove `BANK_FEED_SEPAY_SANDBOX` and the other settings from the test machine (or throw the machine away with its database).
2. The owner deletes the sandbox tokens (and the webhook) in SePay.
3. The accountant's yes or no is on the issue.
4. Offering the feed to a real customer (`BANK_FEED_SEPAY=true` on a deployment) waits for: SePay's written answer to the owner's question (research, item 1), check 1 on each bank that customer uses, the answers of checks 2, 4 and 6, and the updates the findings force in the owner guide (`docs/guides/sepay-bank-feed.md`, slice S4): the portal's real names, the plans, the token's reach.
