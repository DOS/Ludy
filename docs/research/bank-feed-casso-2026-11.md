# Casso as the third bank-feed adapter: what its public pages say, and the design behind the port (#5492)

Status: **research and design, nothing built, nothing signed, no account made, no call made.** Read on 2026-11-30 from public pages only, through a page-reading tool that returns extracts (the pages are Vietnamese; quotes below are short and verbatim, the rest is a translation). Refs [ADR-0039](../adr/0039-bank-feed-connectors.md), [#2045](https://github.com/DOS/Ludy/issues/2045), [#5492](https://github.com/DOS/Ludy/issues/5492), and the first comparison of SePay and Casso, [bank-feed-aggregators-2026-11.md](bank-feed-aggregators-2026-11.md) (2026-11-29, whose decision 1 said "Casso later"). A Vietnamese summary for the owner: [bank-feed-casso-2026-11.vi.md](bank-feed-casso-2026-11.vi.md).

How to read it: every fact has the page it came from. "Not found" means the public pages do not say, not that the answer is no. Where this read and the one of 2026-11-29 disagree, both are written down in "Where the pages disagree" and neither is trusted until a test run settles it. The extracts are not the pages: any number the design depends on is in "What a person must confirm" and is re-checked in a test run before a line of code is merged.

## Recommendation

**Casso is a worthwhile third adapter, but nothing should be coded until two things are answered** (the two blockers below). It is the only candidate that adds Techcombank, Agribank, Eximbank, Timo and LPBank, and its V3 API has real scopes, which SePay's token does not.

- **What it adds.** The banks Casso lists next to the two adapters already built ([banks page](https://casso.vn/api-ngan-hang/)):

  | | Banks |
  |---|---|
  | Tingee (built) | ACB, TPBank, VPBank, OCB, VietinBank, PGBank, Co-opBank |
  | SePay (built) | Vietcombank, BIDV, VietinBank, MB, ACB, VPBank, TPBank, Sacombank, MSB, OCB, KienlongBank, Shinhan |
  | Casso, official bank API | ACB, BIDV, MB, OCB, VietinBank, plus KienlongBank and LPBank "outside this list" |
  | Casso, RPA (scheduled reading) | Agribank, Eximbank, MSB, Techcombank, Timo, TPBank, Vietcombank, VPBank |

  New to Ludy: **Agribank, Eximbank, Techcombank, Timo, LPBank.** Techcombank is the one that matters to small businesses. All five but LPBank are RPA banks, so their lines arrive on a schedule, not live.
- **What it costs the seller.** No permanent free plan was found (SePay has one: 50 incoming transactions a month). A 14-day trial with 100 real transactions, then a yearly plan with "no refund" and no monthly plan ([pricing](https://flow.casso.vn/bang-gia/)); the VND amounts did not load in what was read. Ludy pays nothing and signs nothing on the seller-brings-its-own-credential path below.
- **The two blockers.**
  1. **Which product and which API a seller's account uses.** The Open Platform page (open.casso.vn) embeds a text addressed to AI agents that says the gateway is `https://openapi.casso.vn`, bank data is at `/bank/v1/transactions`, and "do not use Casso Flow `/flow/v3`". The Flow V3 documentation, on the other hand, documents `https://openapi.casso.vn/flow/v3` as the API of a business's Casso Flow account. If the two are two products, the adapter must target the one a seller's own account really has. Neither page was tested.
  2. **May a seller give its credential to third-party software (Ludy) without an agreement between Casso and Ludy's owner?** The terms (version of 2021-08-09) are silent (details below). ADR-0039 point 5 set the same rule for Tingee and the 2026-11-29 research for SePay: build it as a separate package the core does not import by default until the provider confirms in writing.
- **Do not build on API V2.** Casso Flow creates no new V2 API key after the end of 2026-11-30 (today); a V2 key not called since 2026-11-25 12:00 has already expired and the others end 2026-12-31; `oauth.casso.vn` stops on 2027-04-01 ([news, 2026-11-18](https://flow.casso.vn/tin-tuc/ra-mat-open-api-v3/)). Everything below is V3. (The V2 docs say the version stops on 2026-12-31: see "Where the pages disagree".)

## What the pages say

### The API and the token (Casso Flow V3)

- **Host and token.** `https://openapi.casso.vn/flow/v3` for the data. The token is a JWT from `POST https://openapi.casso.vn/oauth/token` with `{"app_id", "app_secret"}`: "Token sống khoảng 15 phút" (`expires_in: 900`), sent as `Authorization: Bearer <token>`; renew when under 60 seconds from expiry. A wrong or missing Bearer is HTTP 401 ([auth](https://flow.casso.vn/docs/v3/casso-api/chung-thuc/tao-api-key-thu-cong/)).
- **Who makes the credential.** An "App" on the Open Platform: "tạo App để được cấp quyền gọi API, rồi bật các scope Flow". The Open Platform home says "Đăng nhập bằng Casso account, tạo credential" ([open.casso.vn](https://open.casso.vn/)). Whether this is open to any Casso account, needs approval, or differs for personal and business accounts: **not found**.
- **Scopes (the useful difference from SePay).** `flow:user:read`, `flow:account:read`, `flow:transaction:read`, `flow:sync:create`, `flow:webhook:read|create|update|delete`. A read-only feed needs `flow:account:read` and `flow:transaction:read` only. Whether an app can be made with just those two: **not found**, but the page lists them as switches ("bật").
- **One token, one business.** "Organization trên JWT phải trùng đúng một business còn sống", else HTTP 403. So a credential reaches exactly one business, and the business's accounts are all the credential reaches.
- **Not found:** how an app credential is revoked, rotated or expires.
- **Endpoints** ([list](https://flow.casso.vn/docs/v3/casso-api/api/), [transactions](https://flow.casso.vn/docs/v3/casso-api/api/lay-giao-dich/), [accounts](https://flow.casso.vn/docs/v3/casso-api/api/lay-tai-khoan-ngan-hang/)):
  - `GET /accounts` and `GET /accounts/:accountId`: `id`, `accountNumber`, `balance`, `bankName`, `endingBalance`, `connectStatus`.
  - `GET /transactions` (the whole business) and `GET /accounts/:accountId/transactions` (one account): `sort` (`ASC` default or `DESC`), `page`, `pageSize` ("default 10, max 100"), `fromDate` (`yyyy-MM-dd`, default 7 days back), `toDate`. The answer has `page`, `pageSize`, `nextPage`, `prevPage`, `totalPages`, `totalRecords`, `records`. **No cursor and no since-id**: page numbers and a day range only.
  - A record on the business list: `id`, `tid`, `description`, `amount`, `cusum_balance`, `when` (`"2021-04-15T00:00:00"`), `bankSubAccId`, `accountId`, `bankCodeName`, `corresponsiveName`, `corresponsiveAccount`. On the per-account list: `reference`, `bookingDate`, `transactionDateTime` (`"2021-04-04T21:10:00Z"`), `amount`, `runningBalance`.
  - The sign of `amount` is shown by example only (`-193000` for a transfer out). The rule is not stated. The timezone of `when` is not stated; the per-account example ends in `Z`.
  - Also `GET /transactions/:id`, `POST /sync` (a sync request, scope `flow:sync:create`) and the webhook endpoints (`POST|GET|PUT|DELETE /webhooks`, body `webhook`, `secure_token`, `income_only`). Ludy needs none of the last two (see the design).
- **Errors.** "Lỗi nghiệp vụ vẫn HTTP 200": a business error comes with HTTP 200 and a code in the body. Codes listed: 0 success; 6 the mapped business is gone; 11 webhook not found; 12 account or transaction not found; 91 a bad `fromDate` or `toDate`; 99 system error (HTTP 500); 401 bad Bearer; 402 plan expired or paused; 403 missing scope or business mapping; 429 quota exceeded. Which of these also travel as the HTTP status: not found.
- **Rate limits.** Two pages, two tables (see "Where the pages disagree"). The transactions page: SPONSOR 2, PIONEER 5, STANDARD 20 requests a minute. The API list page: expired or paused 1, sponsored 2, free 5, small paid 20, medium paid 30, large paid 60 a minute. The token endpoint: 30 requests a minute per IP. Sync: 1 a minute per account, plus a daily limit "by option" (the figure is not given). `Retry-After`: not found.
- **Sandbox.** The pages mention "Playground mô phỏng và tổ chức sandbox với tài khoản test" on the Open Platform and a "demo bank account" with a sync button in the webhook testing page, but **no sandbox host and no way to get a test token** were found, and the "demo account" link on the API page is broken.

### The webhook

Created by the business in its own Casso dashboard (Kết nối > Tích hợp > Thêm tích hợp, then "Webhook" or "Webhook V2"), or by the API above ([setup](https://flow.casso.vn/docs/v3/webhook/thiet-lap-webhook-thu-cong/), [API](https://flow.casso.vn/docs/v3/casso-api/api/thiet-lap-webhook/)). The URL must be public HTTPS.

- **Two kinds.** "Webhook" sends the secret as a plain header `secure-token`: no signature, so a captured request can be replayed. **"Webhook V2"** signs. Ludy would accept V2 only.
- **Secret.** For V2 Casso generates it, per integration ("do Casso tự sinh ra cho mỗi tích hợp"); it can be rotated, and events pending at the rotation keep the old key. Through the API the caller sends `secure_token` instead.
- **Signature (V2).** Header `X-Casso-Signature: t=<timestamp>,v1=<hex>` (example `t=1734924830020,v1=6cec92...`, thirteen digits, so probably milliseconds: not stated). The sample's README step: "thuật toán SHA-512 và mã hóa ở dạng Hex", the secret as the key, over `t + "." + <JSON>` where the JSON is the data with its keys sorted A to Z ([sample repo](https://github.com/CassoHQ/casso-webhook-v2-verify-signature)). The extract does not say "HMAC" and does not say whether the JSON is the whole body or only `data`; the 2026-11-29 read said "HMAC-SHA512 over `t.` plus the JSON of the whole body with keys sorted recursively". No replay window is documented. The sample repo shows no licence file.
- **Payload (V2).** `{"error": 0, "data": {...}}` with one transaction: `id`, `reference`, `description`, `amount`, `runningBalance`, `transactionDateTime` (`"2025-02-12 15:36:21"`), `accountNumber`, `bankName`, `bankAbbreviation`, `virtualAccountNumber`, `virtualAccountName`, and the counterparty fields. The time may lack hours and minutes for some banks (an ACB example ends `00:00:00`). **No business identifier** in the payload: the account number is the only link.
- **Delivery.** Answer 200 within **5 seconds**; the body is not required, except in "Strict mode", where it must contain `success: 1` or `success: true`. Retries "for 24 hours": the first after 1 minute, then growing along the Fibonacci sequence, at most 17 calls, then FAIL. After 24 hours of failures the integration is PAUSED (new events are held and can be replayed from the dashboard), and after 7 days paused it is DISABLED and events cannot be replayed. Each transaction has an `id` to skip repeats by. Ordering: not found. **Source addresses are not published** (the page tells a seller behind a firewall to allow "IP của Casso" without listing them).
- **Test tools.** A "Gọi thử" button sends a test transaction to the URL; a sync button on a demo bank account (Dev/Staging); ngrok and curl samples. Which event types the button sends: not found.

### Banks, plans, terms

- **Banks and method.** Official API (plans SPONSOR and PIONEER, "realtime") and RPA (plan STANDARD, "đồng bộ lịch", scheduled), listed above. "Chỉ đọc sao kê" (read statements only). How a seller authorizes Casso at each bank (OTP or internet-banking login), and personal versus business accounts: **not found.** The terms only say the customer provides "thông tin xác thực để Casso liên kết tài khoản" (clause 8.1).
- **Plans** ([pricing](https://flow.casso.vn/bang-gia/)): SPONSOR and PIONEER "for official API banks", STANDARD "for RPA banks"; "Không có gói tháng"; yearly, "không hoàn tiền sau khi đã thanh toán"; trial of 14 days and 100 real transactions, no card. A transaction is "tiền vào + tiền ra trên mọi tài khoản liên kết" (a virtual account counts incoming only). Prices, per-plan account and transaction limits, and whether API or webhook access needs a given plan: **not found.**
- **Terms** ([version of 2021-08-09](https://casso.vn/thoa-thuan-su-dung-phan-mem/)): the customer (a person or organization) accepts by clicking "Đồng ý"; clause 2.2 gives each paid subscription "một API Key theo đăng ký của khách hàng để khách hàng sử dụng"; 8.3 "mọi truy cập dữ liệu đều ở chế độ chỉ đọc"; 9.3 the customer answers for the people it lets into its data, 9.5 it must tell Casso of unauthorized access at once, 9.6 Casso is not liable for harm from the customer's own users or software; 12 Casso may use derived information for research and product improvement ("will not contain specific contact or transaction data"); 13.2 "AS IS"; 16.4 Casso keeps data at most 30 days after the agreement ends. **A clause on giving the API key or webhook to third-party software: not found.**
- **Privacy** ([page](https://casso.vn/chinh-sach-bao-mat-thong-tin/)): covers website data (name, address, email, phone); bank transaction data, the processor role and a version date: not found. Casso is "đơn vị thu thập và quản lý thông tin"; no fixed retention.

## Where the pages disagree

| What | One page | Another | What the design does |
|---|---|---|---|
| End of V2 | Docs banner and V2 docs: "V2: đến 31/12/2026". | News of 2026-11-18: new keys stop after 2026-11-30, in-use keys end 2026-12-31, `oauth.casso.vn` stops 2027-04-01. | V3 only. |
| Rate limit per plan | Transactions page: SPONSOR 2, PIONEER 5, STANDARD 20 a minute. | API list: 1, 2, 5, 20, 30, 60 a minute for six differently named plans. | Space calls for the lowest figure and back off on 429; settle in the test run. |
| Which API | Flow V3 docs: `https://openapi.casso.vn/flow/v3`. | The agent text on open.casso.vn: `/bank/v1/transactions`, "do not use Flow `/flow/v3`". | Blocker 1; the test run decides. |
| What the signature covers | Today: the `data` object, keys sorted A to Z, SHA-512 with the key. | 2026-11-29: HMAC-SHA512 over the whole body, keys sorted recursively. | The verifier implements what the sample's test vectors prove, and nothing looser. |
| Time of a line | Business list: `when` without an offset. | Per-account list and the webhook: `Z`, or no offset. | Read the date as written, with no conversion; confirm in the test run. |

## What the seller does themselves

No contract with Ludy. In order:

1. Makes a Casso account for the business, links the bank (the way depends on the bank: official API or RPA), and takes the trial or a yearly plan (cost: the seller's).
2. In the Casso Open Platform, makes an app and switches on **only** `flow:account:read` and `flow:transaction:read`, then copies the `app_id` and `app_secret`.
3. In Ludy, connects "Casso" with the two values. Ludy checks them with one read call and lists the accounts; the seller maps each to a ledger account, as for Tingee and SePay.
4. Optional, to get lines in minutes instead of waiting for the daily pull: in Casso Flow, adds a **Webhook V2** (never the plain "Webhook") with the address Ludy shows (it holds a secret key), if the form has an "incoming only" option leaves it **off** (a statement needs money out too; the API has it as `income_only`, the dashboard form was not seen), and pastes the secret Casso generated into Ludy.

What can go wrong for a seller: a plan that expired (the API answers code 402; the screen should say to renew the Casso plan, not to reconnect), a bank whose link needs renewing in Casso, a webhook paused after a day of failures.

## The design behind the existing port

Model: [`packages/bank-feed/src/sepay.ts`](https://github.com/DOS/Ludy/blob/main/packages/bank-feed/src/sepay.ts) and [`tingee.ts`](https://github.com/DOS/Ludy/blob/main/packages/bank-feed/src/tingee.ts). The port is already provider-neutral since S0 of #5492 (`hookHeaders`, `hookIsValidation`, `hookAck`), so no slice has to change shared behaviour first.

### The adapter `bank_casso` (`packages/bank-feed/src/casso.ts`)

- **Read-only, three paths.** `POST /oauth/token`, `GET /flow/v3/accounts` and `GET /flow/v3/accounts/:id/transactions` on `openapi.casso.vn`, through `allowlistedFetch`. A test reads the source and fails on any other path (sync, webhooks, user), as SePay's and Tingee's do. No sandbox host until the test run finds one; then a UAT-only host behind a switch the server refuses on a public deployment, as for the other two.
- **Credential** (sealed by the kernel, opened by the worker only): `{"appId": "...", "appSecret": "...", "webhookSecret": "..."}`, the third optional. Never logged or put in an error (redaction test).
- **The token is never stored.** It lives in the worker process's memory, keyed by a hash of the app id, renewed when under 60 seconds from expiry; a 401 renews once and then fails as `credentials`. The token endpoint allows 30 calls a minute per IP: with one token per connection every 15 minutes a deployment is far below that, and the call is spaced anyway.
- **Accounts:** those with a connected status (the status values are not documented: a test-run item); external id = Casso's account id; the number the books match on is `accountNumber`, as SePay's adapter does since #5531.
- **Pull:** the per-account endpoint, a day window with overlap as SePay's: `fromDate` and `toDate` are whole days, `sort=ASC`, `pageSize=100`, pages until `nextPage` is empty (and the lines seen equal `totalRecords`); the cursor is the window's end, two days back when it reaches the present, so a line the bank posted late is caught and the reference keys it. A single day over the 5000-line cap is `too_many_lines`, with the same halving. Calls are spaced for the lowest documented limit.
- **Line mapping** (amounts stay decimal strings, read from the digits as written, never through a JS number): the sign as Casso gives it (negative is out, to confirm), zero skipped; the date is the day in the written time with no timezone conversion; the description is cleaned of control characters and capped at 1000; the reference is `reference` when it has 1 to 100 characters, else `tid`, else Casso's `id`; the balance is `null`, as SePay's and Tingee's, so the `ref:` key of ADR-0021 point 6 decides and a statement file of the same account dedupes against the feed. A line with no usable amount, date or reference fails the page and the cursor stays.
- **Errors, in the port's kinds.** Because business errors come with HTTP 200, the adapter reads the code in the body as well as the status: 401, 403 and 6 are `credentials` (a new credential or a new scope cures them); 429 is `rate_limited` (back off a minute, as `Retry-After` is not documented); 99 and 5xx are `upstream`; 91 is `upstream` too (it would be Ludy's own bug); **402 (plan expired or paused) needs its own kind**, because nothing the seller does in Ludy cures it and the screen must say what to do. An answer without a recognizable shape is refused rather than read as an empty page.
- **The webhook as a hint only** (ADR-0039 point 2: nothing in a body is stored as a transaction; a good notice only queues one coalesced pull):
  - `hookHeaders`: the timestamp is the `t=` part and the signature the whole `X-Casso-Signature` value; the id a waiting notice is deduplicated by is made from the header (there is no request id header), as SePay's is.
  - `hookIsValidation`: false (no address check). `hookAck`: `200` with `{"success": true}`, which satisfies both Strict mode and plain 200 mode and is the answer SePay's adapter already uses.
  - `hookTimestampFresh`: thirteen digits, at most 5 minutes from the clock either way (the window is Ludy's own; Casso documents none). Casso retries for 24 hours; if a retry keeps its original `t` it fails the window and only costs a hint, since the daily pull is the floor.
  - `verifyHook`: parse the body, sort the keys, minify, sign `t + "." + json` as the sample's vectors prove (SHA-512 or HMAC-SHA512, whole body or `data`), compare in constant time, and refuse a notice when the connection holds no webhook secret, counted against the hook so its owner sees the secret was never given (as SePay's). **Unlike SePay and Tingee this cannot be checked on the raw bytes: it re-serializes the JSON, so number formatting and escaping must match Casso's byte for byte or a genuine notice is refused** (a cost of one hint, never of a transaction). The plain `secure-token` webhook is not accepted.
  - The body names no business, so a good signature of the seller's own secret is what ties a notice to the connection, as for SePay. The hook per-address limits, the 16 KB cap, the budget and the stop after ten refused notices an hour all apply unchanged. A stopped hook still answers 200, so Casso never pauses the integration.
  - Source addresses are not published, so no address check is possible; the signature is the only check.

### Slices

Each is one PR to `dev` with `Refs #5492`, the acceptance of each carrying the six review lines of AGENTS.md. **No slice adds a model call: the AI part** is that Ly's existing bank matching proposes vouchers from the new lines exactly as from file lines, a person approves, and the feed works with AI off.

| Slice | Content | Protected or shared-core paths |
|---|---|---|
| **C0** | The person steps: the two blockers (below), a Casso test account, and the secret procedure for the test credential. Nothing is merged before C0 answers blocker 1. | none (people) |
| **C1** | The adapter, a recorded-shape fake (`packages/bank-feed/test/casso-fake.ts`) and unit tests: mapping (in, out, empty reference, a time without hours), paging, window halving, token renewal, the 200-with-a-code errors, signature test vectors from the sample repo, the replay window, redaction, and the source guard on paths. | none |
| **C2** | Wiring, off by default (`BANK_FEED_CASSO=false`, `CREDENTIAL_KEY` required when on), `openapi.casso.vn` in the sync queue's declared hosts and the job egress invariant (#1653), DB tests beside SePay's. The provider id `bank_casso` joins `BANK_FEED_PROVIDERS`. No migration expected (confirm in the PR). | the egress invariant fixture under `test/invariant/` if it lists hosts (protected) |
| **C3** | The webhook entry for Casso on the existing hook route (address, key, rotate, the secret field). | `apps/kernel/src/http.ts` only if S0 left anything |
| **C4** | The screen's Casso card (including the plan-expired message and "never the plain Webhook, incoming-only off") and a bilingual guide `docs/guides/casso-bank-feed.md`. | none |
| **C5** | The test run in Casso's sandbox or demo account as a runbook beside `sepay-uat-check.md`; the feed is offered to a real company only after it. | none |

C1 can start after the first answer of C0 (it adds files only).

### Fit check (the scope gate)

- **Fit:** reconciling the bank is a monthly task for every small business; a third adapter reaches the banks the other two do not (Techcombank above all).
- **Smallest slice:** one person pastes two values and maps accounts; with no setting changed nothing appears (off unless the deployment enables it).
- **Out of scope, as in ADR-0039:** payment initiation, any write to Casso (sync, webhooks, user), a Ludy-held Open Platform app serving many customers (not found whether it is possible; it would need Casso's approval and probably a contract, an owner decision).

## What a person must confirm (before any code merges)

| # | What | Who | Why it matters |
|---|---|---|---|
| 1 | **Blocker 1.** In a test, with a Casso account the owner makes: is the API of a business's own account `https://openapi.casso.vn/flow/v3` (Flow V3), or the gateway named in the agent text (`/bank/v1/transactions`)? Can any Casso account make an app in the Open Platform with only the two read scopes, with no approval? | The owner makes the account (a person step); the coordinator runs the checks. | Decides whether the adapter can exist as described. |
| 2 | **Blocker 2.** Ask Casso in writing: may a seller give its app credential and webhook to third-party software (Ludy) without any agreement between Casso and the software's owner? Terms of 2021-08-09 are silent; clauses 2.2, 9.3 and 9.6 put use and its risks on the customer. Also ask: can one Open Platform app serve many customers' businesses, do apps need approval, is there a developer agreement. | The owner, or the coordinator for the owner. | ADR-0039 point 5: the adapter lives in the core only once the provider confirms in writing. |
| 3 | A real test run of everything the design calls "assumed": the signature (hash or HMAC, whole body or `data`, the key's form, `t` in milliseconds, the sample vectors), the sign of `amount`, the timezone and the `Z`, `reference` versus `tid` and that the webhook's `reference` equals the pull's, the statuses of `connectStatus`, which error codes travel as HTTP statuses, the per-plan rate limit and its 429, the daily sync limit, whether a retry is re-signed. | The coordinator, on a test machine, as a runbook like the SePay one. | Every "to confirm" above. |
| 4 | The accountant checks the first real lines against a bank statement of the same account (as for Tingee and SePay). | The accountant (#61). | The dedupe between a statement file and the feed rests on the reference. |
| 5 | How the RPA banks log in (the seller's internet-banking credentials, or an OTP) and whether personal accounts are covered. If it is a stored internet-banking login at Casso, say so plainly in the guide. | The owner, from Casso, for the guide's wording. | A seller should know whose hands their bank login is in. |
| 6 | Prices of the plans and what each includes (the page did not load); whether API and webhook access need a particular plan. | The owner (a person looks at the page). | The guide and the card must not promise a feed on a plan that has no API. |
| 7 | Privacy: Casso keeps data 30 days after the end of the agreement and may use derived information; the privacy page does not cover bank data or name a processor role. The seller should know this when it connects. | The owner (for the guide's wording); a lawyer if the owner wants. | The lines hold payers' names. |

## Open risks

- **A V3 app credential is scoped, but the extract does not show it can be limited at creation.** If an app can only be made with every Flow scope (including `flow:webhook:delete` and `flow:sync:create`), a stolen credential is broader than read. Mitigation: sealed per org, opened by the worker only, three paths in code, guide text; the owner decides if that is acceptable (item 1).
- **Re-serializing the webhook JSON is fragile** (see above): a mismatch silences the hook, not the books; the daily pull is the floor.
- **RPA banks are scheduled, not live,** so a Casso feed for Techcombank is no faster than the daily pull; the card must not promise otherwise.
- **The product itself is moving:** V2 ends within months, the V3 pages disagree with each other in four places, and the Open Platform text points at a different gateway. Recorded-shape fakes keep CI independent of Casso; the test run is the check before each customer offering.
- **Cost to the seller from day 15** with no free plan found.

## What was read

Casso (operator Công ty TNHH Casso, tax code 0316794479 per its terms), all on 2026-11-30:
- V3: [overview](https://flow.casso.vn/docs/v3/), [auth](https://flow.casso.vn/docs/v3/casso-api/chung-thuc/tao-api-key-thu-cong/), [API list](https://flow.casso.vn/docs/v3/casso-api/api/), [transactions](https://flow.casso.vn/docs/v3/casso-api/api/lay-giao-dich/), [accounts](https://flow.casso.vn/docs/v3/casso-api/api/lay-tai-khoan-ngan-hang/), [webhook API](https://flow.casso.vn/docs/v3/casso-api/api/thiet-lap-webhook/), [webhook setup](https://flow.casso.vn/docs/v3/webhook/thiet-lap-webhook-thu-cong/), [webhook test](https://flow.casso.vn/docs/v3/webhook/gia-lap-giao-dich-den/), [Open Platform](https://open.casso.vn/), [launch and sunset news](https://flow.casso.vn/tin-tuc/ra-mat-open-api-v3/);
- V2: [webhook setup](https://flow.casso.vn/docs/v2/webhook/thiet-lap-webhook-thu-cong/), [webhook test](https://flow.casso.vn/docs/v2/webhook/gia-lap-giao-dich-den/), [change log](https://flow.casso.vn/docs/v2/tai-nguyen-khac/change-log/), [signature sample](https://github.com/CassoHQ/casso-webhook-v2-verify-signature);
- [pricing](https://flow.casso.vn/bang-gia/) (the plan table did not load), [banks](https://casso.vn/api-ngan-hang/), [terms, version 2021-08-09](https://casso.vn/thoa-thuan-su-dung-phan-mem/), [privacy](https://casso.vn/chinh-sach-bao-mat-thong-tin/).

Not read: `openapi.json`, the sync-check and user-info pages, the Open Platform's app-creation screens (they need a login), the Bank Sync gateway the agent text names, payOS and other candidates. No account was made and no call was made to any Casso host.
